"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { RunOutcome } from "@/lib/lifecycle/lifecycle-manager";
import type { TaskState, EventEnvelope } from "@/lib/events/types";
import { GATE_FOOTER } from "@/lib/copy/glossary";
import { announceRunPhase } from "@/lib/ui/run-phase-bus";
import { describeOutcome, repoFromUrl, routes } from "@/lib/ui/run-routes";
import { SealBadge } from "@/components/ui/SealBadge";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill } from "@/components/ui/StatusPill";
import { StageActionBar } from "@/components/ui/StageActionBar";
import {
  ReliquaryBeforeAfterTable,
  type BeforeAfterRowData,
  type BeforeAfterCellData,
} from "./ReliquaryBeforeAfterTable";
import {
  ReliquaryDiffViewer,
  type DiffHunk,
} from "./ReliquaryDiffViewer";
import {
  ReliquaryTaskLedger,
  type TaskLedgerItem,
} from "./ReliquaryTaskLedger";
import {
  ReliquaryArtifactDownloads,
  type ReliquaryArtifactItem,
  type ServedArtifactChecksum,
} from "./ReliquaryArtifactDownloads";
import { OpenInKiroHandoff } from "./OpenInKiroHandoff";
import type {
  KiroHandoffCertificate,
  KiroHandoffCommandStep,
} from "@/lib/artifacts/kiro-handoff";

export interface ReliquaryPushInfo {
  enabled: boolean;
  targetFork?: string;
  branch?: string;
}

export interface ReliquaryReportCheckInfo {
  passed: boolean;
  failed?: boolean;
  reading?: string | null;
}

export interface ReliquaryViewProps {
  runId: string;
  outcome?: RunOutcome | string;
  owner?: string;
  repo?: string;
  baseSha?: string;
  headSha?: string;
  packing?: boolean;
  hidden?: boolean;
  push?: ReliquaryPushInfo;
  reportCheck?: ReliquaryReportCheckInfo;
  beforeAfterRows?: BeforeAfterRowData[];
  diff?: string | null;
  hunks?: DiffHunk[];
  tasks?: TaskLedgerItem[];
  artifacts?: ReliquaryArtifactItem[];
  servedArtifacts?: Record<string, ServedArtifactChecksum>;
  initialEvents?: EventEnvelope[];
  certificate?: KiroHandoffCertificate | null;
}

export function formatOutcomeBannerText(
  outcome?: RunOutcome | string | null,
  buildPassed?: boolean,
  testsPassed?: boolean,
  hasBuild?: boolean
): string {
  const o = (outcome || "").toLowerCase();

  // Requirement 38.2: show "Resurrected" only when both final-check build and repo tests passed.
  // A repository with no build script has nothing to build: that is "not
  // applicable", not a failure, so `hasBuild === false` never downgrades the
  // recorded outcome.
  if (o === "resurrected") {
    const buildFailed = hasBuild === false ? false : buildPassed === false;
    if (buildFailed || testsPassed === false) {
      if (
        !buildFailed &&
        hasBuild !== false &&
        buildPassed === true &&
        testsPassed === false
      ) {
        return describeOutcome("resurrected_build_only").label;
      }
      return describeOutcome("partial").label;
    }
    return describeOutcome("resurrected").label;
  }

  if (!o) {
    return "Run Complete";
  }

  const described = describeOutcome(o);
  if (
    described.tone === "neutral" &&
    o !== "cancelled" &&
    described.label === o &&
    outcome
  ) {
    return String(outcome);
  }
  return described.label;
}

/**
 * Merge certificate fragments into one, applying later parts over earlier ones
 * for scalar and per-step fields. Rows are taken from the last part that
 * actually recorded any. Returns null when nothing was supplied.
 */
function mergeHandoffCertificates(
  ...parts: Array<KiroHandoffCertificate | null | undefined>
): KiroHandoffCertificate | null {
  const defined = parts.filter((p): p is KiroHandoffCertificate => !!p);
  if (defined.length === 0) return null;
  const merged: KiroHandoffCertificate = {};
  for (const part of defined) {
    if (part.primaryLanguage) merged.primaryLanguage = part.primaryLanguage;
    if (part.packageManager) merged.packageManager = part.packageManager;
    if (part.install) merged.install = part.install;
    if (part.retry) merged.retry = part.retry;
    if (part.build) merged.build = part.build;
    if (part.test) merged.test = part.test;
    if (part.rows && part.rows.length > 0) merged.rows = part.rows;
  }
  return merged;
}

/** Map before/after table keys to the certificate step they describe. */
function beforeAfterStepKey(key: string): "install" | "build" | "test" | null {
  if (key === "install") return "install";
  if (key === "build") return "build";
  if (key === "test" || key === "tests_repo") return "test";
  return null;
}

/**
 * Derive a view of the recorded certificate with before/after table statuses
 * filled in for steps that carry a recorded command but no status yet. Pure:
 * it never mutates the recorded certificate and never fabricates a command that
 * was not recorded, so an inapplicable step stays omitted rather than guessed.
 * Only an absent status (undefined or empty) is populated; an explicit recorded
 * status is never overwritten.
 */
function applyBeforeAfterFallback(
  cert: KiroHandoffCertificate | null,
  rows: BeforeAfterRowData[] | undefined
): KiroHandoffCertificate | null {
  if (!cert || !rows || rows.length === 0) return cert;

  const fallback: Partial<Record<"install" | "build" | "test", string>> = {};
  for (const row of rows) {
    const step = beforeAfterStepKey(row.key);
    if (!step || fallback[step] !== undefined) continue;
    const status = row.after?.status ?? row.before?.status;
    if (typeof status === "string" && status.length > 0) fallback[step] = status;
  }

  const hasExplicitStatus = (step: KiroHandoffCommandStep): boolean =>
    typeof step.status === "string" && step.status.trim().length > 0;

  const withFallback = (
    step: KiroHandoffCommandStep | undefined,
    key: "install" | "build" | "test"
  ): KiroHandoffCommandStep | undefined => {
    if (!step || hasExplicitStatus(step)) return step;
    const status = fallback[key];
    return status ? { ...step, status } : step;
  };

  let changed = false;

  const install = withFallback(cert.install, "install");
  const build = withFallback(cert.build, "build");
  const test = withFallback(cert.test, "test");
  if (install !== cert.install) changed = true;
  if (build !== cert.build) changed = true;
  if (test !== cert.test) changed = true;

  // Retry has no dedicated before/after row; keep it as recorded.
  const retry = cert.retry;

  let certRows = cert.rows;
  if (Array.isArray(cert.rows) && cert.rows.length > 0) {
    let rowsChanged = false;
    const nextRows = cert.rows.map((entry) => {
      const key =
        entry.step === "install" || entry.step === "build" || entry.step === "test"
          ? entry.step
          : entry.step === "tests_repo"
            ? "test"
            : null;
      if (!key) return entry;
      const patched = withFallback(entry, key);
      if (patched !== entry) rowsChanged = true;
      return patched;
    });
    if (rowsChanged) {
      certRows = nextRows;
      changed = true;
    }
  }

  if (!changed) return cert;
  return { ...cert, install, retry, build, test, rows: certRows };
}

export function parseEventsData(events: EventEnvelope[]): {
  outcome?: string;
  packing?: boolean;
  hidden?: boolean;
  baseSha?: string;
  owner?: string;
  repo?: string;
  buildPassed?: boolean;
  testsPassed?: boolean;
  /** Recorded final_check.result.hasBuild; false means no build script exists. */
  hasBuild?: boolean;
  tasks?: Record<string, TaskLedgerItem>;
  artifacts?: ReliquaryArtifactItem[];
  reportCheck?: ReliquaryReportCheckInfo;
  certificate?: KiroHandoffCertificate;
} {
  let runOutcome: string | undefined = undefined;
  let isPacking: boolean | undefined = undefined;
  let isHidden: boolean | undefined = undefined;
  let certBaseSha: string | undefined = undefined;
  let certOwner: string | undefined = undefined;
  let certRepo: string | undefined = undefined;
  let finalBuildPassed: boolean | undefined = undefined;
  let finalTestsPassed: boolean | undefined = undefined;
  let finalHasBuild: boolean | undefined = undefined;
  let repCheck: ReliquaryReportCheckInfo | undefined = undefined;
  let certPrimaryLanguage: string | undefined = undefined;
  let certPackageManager: string | undefined = undefined;
  const certCommandRows: KiroHandoffCommandStep[] = [];
  const discoveredTasks: Record<string, TaskLedgerItem> = {};
  const discoveredArtifacts: ReliquaryArtifactItem[] = [];

  const upsertArtifact = (entry: ReliquaryArtifactItem) => {
    const idx = discoveredArtifacts.findIndex((item) => item.id === entry.id);
    if (idx === -1) {
      discoveredArtifacts.push(entry);
      return;
    }
    const prev = discoveredArtifacts[idx];
    const nextFileName =
      entry.fileName && entry.fileName !== "artifact"
        ? entry.fileName
        : prev.fileName;
    const nextName =
      entry.name && entry.name !== entry.kind
        ? entry.name
        : prev.name !== prev.kind
        ? prev.name
        : nextFileName !== "artifact"
        ? nextFileName
        : entry.name;
    discoveredArtifacts[idx] = {
      ...prev,
      ...entry,
      fileName: nextFileName,
      name: nextName,
      size: entry.size !== undefined ? entry.size : prev.size,
      sha256: entry.sha256 !== undefined ? entry.sha256 : prev.sha256,
    };
  };

  for (const ev of events) {
    if (ev.kind === "admin.hide") {
      isHidden = true;
    }

    if (ev.kind === "exhume.certificate") {
      const d = ev.data as Record<string, unknown>;
      const bs = d?.baseSha;
      if (typeof bs === "string" && bs.length > 0) {
        certBaseSha = bs;
      }
      if (typeof d?.owner === "string" && d.owner.length > 0) certOwner = d.owner;
      if (typeof d?.repo === "string" && d.repo.length > 0) certRepo = d.repo;
      if ((!certOwner || !certRepo) && typeof d?.repoUrl === "string" && d.repoUrl.length > 0) {
        const parsed = repoFromUrl(d.repoUrl);
        if (parsed) {
          if (!certOwner) certOwner = parsed.owner;
          if (!certRepo) certRepo = parsed.repo;
        }
      }
      if (typeof d?.primaryLanguage === "string" && d.primaryLanguage.length > 0) {
        certPrimaryLanguage = d.primaryLanguage;
      }
      if (typeof d?.packageManager === "string" && d.packageManager.length > 0) {
        certPackageManager = d.packageManager;
      }
    }

    if (ev.kind === "command.result") {
      const d = ev.data as Record<string, unknown>;
      const step = typeof d?.step === "string" ? d.step : undefined;
      // Prefer a recorded argv array (each element shell-quoted individually by
      // the handoff builder) over a flattened commandLine/command string so
      // arguments with spaces or shell metacharacters keep their quoting.
      const argv = d?.argv;
      let commandLine: string | string[] | undefined;
      if (Array.isArray(argv) && argv.every((x) => typeof x === "string")) {
        commandLine = argv as string[];
      } else if (typeof d?.commandLine === "string") {
        commandLine = d.commandLine;
      } else if (typeof d?.command === "string") {
        commandLine = d.command;
      }
      const status = typeof d?.status === "string" ? d.status : undefined;
      const noTestsFound = d?.noTestsFound === true;
      if (step !== undefined || commandLine !== undefined || status !== undefined) {
        const row: KiroHandoffCommandStep = {};
        if (step !== undefined) row.step = step;
        if (commandLine !== undefined) row.command = commandLine;
        if (status !== undefined) row.status = status;
        if (noTestsFound) row.noTestsFound = true;
        certCommandRows.push(row);
      }
    }

    if (ev.kind === "final_check.result") {
      const d = ev.data as Record<string, unknown>;
      if (typeof d?.buildPassed === "boolean") finalBuildPassed = d.buildPassed;
      if (typeof d?.testsPassed === "boolean") finalTestsPassed = d.testsPassed;
      if (typeof d?.hasBuild === "boolean") finalHasBuild = d.hasBuild;
    }

    if (ev.kind === "run.phase") {
      const ph = (ev.data as Record<string, unknown>)?.phase ?? (ev.data as Record<string, unknown>)?.to;
      if (ph === "report" || ph === "final_check") {
        isPacking = true;
      } else if (ph === "done") {
        isPacking = false;
      }
    }

    if (ev.kind === "run.done") {
      isPacking = false;
      const data = ev.data as Record<string, unknown>;
      if (typeof data?.outcome === "string") {
        runOutcome = data.outcome;
      }
      if (data?.manifest && typeof data.manifest === "object") {
        const man = data.manifest as Record<string, unknown>;
        const rawArtifacts = (man.artifacts ?? {}) as Record<string, unknown>;
        for (const [k, item] of Object.entries(rawArtifacts)) {
          if (item && typeof item === "object") {
            const artObj = item as Record<string, unknown>;
            upsertArtifact({
              id: k,
              name: String(artObj.fileName || artObj.name || k),
              fileName: String(artObj.fileName || k),
              kind: String(artObj.kind || k),
              size: typeof artObj.byteSize === "number" ? artObj.byteSize : undefined,
              sha256: typeof artObj.sha256 === "string" ? artObj.sha256 : undefined,
            });
          }
        }
      }
    }

    if (ev.kind === "artifact.ready") {
      const data = ev.data as Record<string, unknown>;
      const pathBase =
        typeof data?.path === "string" && data.path.length > 0
          ? data.path.split(/[\\/]/).pop()
          : undefined;
      const fileName = String(data?.fileName || pathBase || "artifact");
      upsertArtifact({
        id: String(data?.kind || `art-${discoveredArtifacts.length}`),
        name: String(
          data?.fileName ||
            data?.name ||
            (fileName !== "artifact" ? fileName : data?.kind)
        ),
        fileName,
        kind: String(data?.kind || "patch"),
        size: typeof data?.byteSize === "number" ? data.byteSize : undefined,
        sha256: typeof data?.sha256 === "string" ? data.sha256 : undefined,
      });
    }

    if (ev.kind === "task.state") {
      const tid = ev.taskId || String(ev.data?.taskId || `task-${Object.keys(discoveredTasks).length + 1}`);
      const state = String(ev.data?.state || "pending") as TaskState;
      if (!discoveredTasks[tid]) {
        discoveredTasks[tid] = {
          id: tid,
          title: typeof ev.data?.title === "string" ? ev.data.title : undefined,
          state,
          attempts: typeof ev.attempt === "number" ? ev.attempt : 1,
        };
      } else {
        discoveredTasks[tid].state = state;
        if (typeof ev.attempt === "number") {
          discoveredTasks[tid].attempts = ev.attempt;
        }
      }
    }

    if (ev.kind === "task.merged") {
      const tid = ev.taskId || String(ev.data?.taskId || "");
      if (tid) {
        if (!discoveredTasks[tid]) {
          discoveredTasks[tid] = {
            id: tid,
            title: typeof ev.data?.title === "string" ? ev.data.title : undefined,
            state: "merged",
            attempts: typeof ev.attempt === "number" ? ev.attempt : 1,
          };
        } else {
          discoveredTasks[tid].state = "merged";
          if (typeof ev.attempt === "number") {
            discoveredTasks[tid].attempts = ev.attempt;
          }
        }
      }
    }

    if (ev.kind === "verdict") {
      const tid = String(ev.data?.target || ev.data?.taskId || ev.taskId || "");
      if (tid && discoveredTasks[tid]) {
        discoveredTasks[tid].verdict = String(ev.data?.verdict || "");
        if (Array.isArray(ev.data?.reasons)) {
          discoveredTasks[tid].reasons = ev.data.reasons as string[];
        }
      }
    }

    if (ev.kind === "report.checked") {
      const ok = Boolean(ev.data?.ok || ev.data?.passed);
      repCheck = {
        passed: ok,
        failed: !ok,
        reading: ok ? String(ev.data?.reading || "") : null,
      };
    }
  }

  let certificate: KiroHandoffCertificate | undefined = undefined;
  if (
    certPrimaryLanguage !== undefined ||
    certPackageManager !== undefined ||
    certCommandRows.length > 0
  ) {
    const lastByStep = (name: string): KiroHandoffCommandStep | undefined => {
      for (let i = certCommandRows.length - 1; i >= 0; i--) {
        if (certCommandRows[i].step === name) return certCommandRows[i];
      }
      return undefined;
    };
    const installRow = lastByStep("install");
    const retryRow = lastByStep("retry");
    const buildRow = lastByStep("build");
    const testRow = lastByStep("test");
    certificate = {
      ...(certPrimaryLanguage !== undefined ? { primaryLanguage: certPrimaryLanguage } : {}),
      ...(certPackageManager !== undefined ? { packageManager: certPackageManager } : {}),
      ...(installRow ? { install: installRow } : {}),
      ...(retryRow ? { retry: retryRow } : {}),
      ...(buildRow ? { build: buildRow } : {}),
      ...(testRow ? { test: testRow } : {}),
      ...(certCommandRows.length > 0 ? { rows: certCommandRows } : {}),
    };
  }

  return {
    outcome: runOutcome,
    packing: isPacking,
    hidden: isHidden,
    baseSha: certBaseSha,
    owner: certOwner,
    repo: certRepo,
    buildPassed: finalBuildPassed,
    testsPassed: finalTestsPassed,
    hasBuild: finalHasBuild,
    tasks: Object.keys(discoveredTasks).length > 0 ? discoveredTasks : undefined,
    artifacts: discoveredArtifacts.length > 0 ? discoveredArtifacts : undefined,
    reportCheck: repCheck,
    certificate,
  };
}

export function ReliquaryView({
  runId,
  outcome: initialOutcome,
  owner: propOwner,
  repo: propRepo,
  baseSha: propBaseSha,
  headSha: propHeadSha,
  packing: propPacking,
  hidden: propHidden,
  push: propPush,
  reportCheck: propReportCheck,
  beforeAfterRows: propBeforeAfterRows,
  diff: propDiff,
  hunks: propHunks,
  tasks: propTasks,
  artifacts: propArtifacts,
  servedArtifacts,
  initialEvents,
  certificate: propCertificate,
}: ReliquaryViewProps) {
  const initialParsed = initialEvents ? parseEventsData(initialEvents) : null;

  const hasInitialProps = Boolean(
    initialOutcome !== undefined ||
    propBeforeAfterRows !== undefined ||
    initialEvents !== undefined ||
    propHidden !== undefined ||
    propPush !== undefined ||
    propReportCheck !== undefined ||
    propDiff !== undefined ||
    propHunks !== undefined ||
    propTasks !== undefined ||
    propArtifacts !== undefined ||
    propOwner !== undefined ||
    propRepo !== undefined ||
    propBaseSha !== undefined
  );

  const [loading, setLoading] = useState<boolean>(!hasInitialProps);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Phase reported by /api/runs/[runId]; null when not loaded from the server.
  const [runPhase, setRunPhase] = useState<string | null>(null);

  // Run outcome and lifecycle state: do NOT pre-seed 'resurrected' when initialOutcome is absent!
  const [outcome, setOutcome] = useState<string | undefined>(
    initialOutcome ?? initialParsed?.outcome
  );
  const [packing, setPacking] = useState<boolean>(
    propPacking !== undefined ? Boolean(propPacking) : Boolean(initialParsed?.packing)
  );
  const [hidden, setHidden] = useState<boolean>(
    propHidden !== undefined ? Boolean(propHidden) : Boolean(initialParsed?.hidden)
  );
  const [owner, setOwner] = useState<string | undefined>(propOwner ?? initialParsed?.owner);
  const [repo, setRepo] = useState<string | undefined>(propRepo ?? initialParsed?.repo);
  const [baseSha, setBaseSha] = useState<string>(propBaseSha ?? initialParsed?.baseSha ?? "0000000");
  const [headSha, setHeadSha] = useState<string>(propHeadSha ?? "0000000");
  // Repository metadata is available whenever both owner and repo are known,
  // regardless of whether they came from props, events, or the run record.
  const hasRepoMetadata = Boolean(owner && repo);
  const [eventBuildPassed, setEventBuildPassed] = useState<boolean | undefined>(
    initialParsed?.buildPassed
  );
  const [eventTestsPassed, setEventTestsPassed] = useState<boolean | undefined>(
    initialParsed?.testsPassed
  );
  const [eventHasBuild, setEventHasBuild] = useState<boolean | undefined>(
    initialParsed?.hasBuild
  );

  const [pushInfo, setPushInfo] = useState<ReliquaryPushInfo | undefined>(propPush);
  const [reportCheckInfo, setReportCheckInfo] = useState<ReliquaryReportCheckInfo | undefined>(
    propReportCheck ?? initialParsed?.reportCheck
  );

  const [beforeAfterRows, setBeforeAfterRows] = useState<BeforeAfterRowData[] | undefined>(
    propBeforeAfterRows
  );
  const [diff, setDiff] = useState<string | null | undefined>(propDiff);
  const [hunks, setHunks] = useState<DiffHunk[] | undefined>(propHunks);
  const [tasks, setTasks] = useState<TaskLedgerItem[] | undefined>(
    propTasks ?? (initialParsed?.tasks ? Object.values(initialParsed.tasks) : undefined)
  );
  const [artifacts, setArtifacts] = useState<ReliquaryArtifactItem[] | undefined>(
    propArtifacts ?? initialParsed?.artifacts
  );
  // Verification commands for the handoff are derived only from what the run
  // actually recorded (certificate / command rows); never assumed.
  const [handoffCertificate, setHandoffCertificate] = useState<KiroHandoffCertificate | null>(
    mergeHandoffCertificates(initialParsed?.certificate, propCertificate) ?? null
  );

  // Derived purely from the recorded certificate and the before/after table so
  // late-arriving data or table updates recompute cleanly without stale values
  // or effect loops. The recorded certificate itself is never mutated.
  const effectiveHandoffCertificate = useMemo(
    () => applyBeforeAfterFallback(handoffCertificate, beforeAfterRows),
    [handoffCertificate, beforeAfterRows]
  );

  // Sync prop changes
  useEffect(() => {
    if (initialOutcome !== undefined) setOutcome(initialOutcome);
  }, [initialOutcome]);

  useEffect(() => {
    if (propPacking !== undefined) setPacking(propPacking);
  }, [propPacking]);

  useEffect(() => {
    if (propHidden !== undefined) setHidden(propHidden);
  }, [propHidden]);

  useEffect(() => {
    if (propPush !== undefined) setPushInfo(propPush);
  }, [propPush]);

  useEffect(() => {
    if (propReportCheck !== undefined) setReportCheckInfo(propReportCheck);
  }, [propReportCheck]);

  useEffect(() => {
    if (propOwner !== undefined) setOwner(propOwner);
  }, [propOwner]);

  useEffect(() => {
    if (propRepo !== undefined) setRepo(propRepo);
  }, [propRepo]);

  useEffect(() => {
    if (propBaseSha !== undefined) setBaseSha(propBaseSha);
  }, [propBaseSha]);

  useEffect(() => {
    if (propHeadSha !== undefined) setHeadSha(propHeadSha);
  }, [propHeadSha]);

  useEffect(() => {
    if (propBeforeAfterRows !== undefined) setBeforeAfterRows(propBeforeAfterRows);
  }, [propBeforeAfterRows]);

  useEffect(() => {
    if (propDiff !== undefined) setDiff(propDiff);
  }, [propDiff]);

  useEffect(() => {
    if (propHunks !== undefined) setHunks(propHunks);
  }, [propHunks]);

  useEffect(() => {
    if (propTasks !== undefined) setTasks(propTasks);
  }, [propTasks]);

  useEffect(() => {
    if (propArtifacts !== undefined) setArtifacts(propArtifacts);
  }, [propArtifacts]);

  useEffect(() => {
    if (propCertificate !== undefined) {
      setHandoffCertificate((prev) => mergeHandoffCertificates(prev, propCertificate));
    }
  }, [propCertificate]);

  const hasServedArtifacts = servedArtifacts !== undefined;

  // If initial props are omitted, fetch BOTH /api/runs/[runId] (authoritative) AND /api/runs/[runId]/events?from=1 (supplement/fallback)
  useEffect(() => {
    if (initialOutcome || propBeforeAfterRows || initialEvents) {
      if (initialEvents) {
        const parsed = parseEventsData(initialEvents);
        if (parsed.outcome !== undefined) setOutcome(parsed.outcome);
        if (parsed.packing !== undefined) setPacking(parsed.packing);
        if (parsed.hidden !== undefined) setHidden(parsed.hidden);
        if (parsed.baseSha !== undefined) {
          setBaseSha((prev) => (prev === "0000000" ? parsed.baseSha! : prev));
        }
        if (parsed.owner) setOwner(parsed.owner);
        if (parsed.repo) setRepo(parsed.repo);
        if (parsed.buildPassed !== undefined) setEventBuildPassed(parsed.buildPassed);
        if (parsed.testsPassed !== undefined) setEventTestsPassed(parsed.testsPassed);
        if (parsed.hasBuild !== undefined) setEventHasBuild(parsed.hasBuild);
        if (parsed.tasks) setTasks(Object.values(parsed.tasks));
        if (parsed.artifacts) setArtifacts(parsed.artifacts);
        if (parsed.reportCheck) setReportCheckInfo(parsed.reportCheck);
        if (parsed.certificate) {
          setHandoffCertificate((prev) => mergeHandoffCertificates(prev, parsed.certificate));
        }
      }
      setLoading(false);
      return;
    }

    let cancelled = false;

    async function fetchRunData() {
      try {
        setLoading(true);
        setErrorMessage(null);

        // Fetch BOTH /api/runs/[runId] (authoritative) and /api/runs/[runId]/events?from=1 (supplement/fallback)
        const [runRes, eventsRes] = await Promise.allSettled([
          fetch(`/api/runs/${encodeURIComponent(runId)}`),
          fetch(`/api/runs/${encodeURIComponent(runId)}/events?from=1`),
        ]);

        if (cancelled) return;

        let runData: any = null;
        let eventsData: EventEnvelope[] | null = null;

        if (runRes.status === "fulfilled" && runRes.value.ok) {
          try {
            runData = await runRes.value.json();
          } catch {}
        }

        if (eventsRes.status === "fulfilled" && eventsRes.value.ok) {
          try {
            const parsed = await eventsRes.value.json();
            if (Array.isArray(parsed)) {
              eventsData = parsed;
            }
          } catch {}
        }

        if (!runData && !eventsData) {
          const run404 = runRes.status === "fulfilled" && runRes.value.status === 404;
          const events404 = eventsRes.status === "fulfilled" && eventsRes.value.status === 404;
          if (run404 || events404) {
            setErrorMessage("Run not found.");
          } else {
            setErrorMessage("Failed to load relics from event store.");
          }
          setLoading(false);
          return;
        }

        // Authoritative data from /api/runs/[runId]
        if (runData) {
          if (typeof runData.phase === "string") {
            setRunPhase(runData.phase);
            announceRunPhase({
              runId,
              phase: runData.phase,
              outcome: typeof runData.outcome === "string" ? runData.outcome : null,
            });
          }
          if (runData.outcome) setOutcome(runData.outcome);
          if (typeof runData.hidden === "boolean") setHidden(runData.hidden);
          if (runData.push) setPushInfo(runData.push);
          if (runData.reportCheck) setReportCheckInfo(runData.reportCheck);
          if (Array.isArray(runData.beforeAfterRows) && runData.beforeAfterRows.length > 0) {
            setBeforeAfterRows(runData.beforeAfterRows);
          }
          if (runData.diff !== undefined) setDiff(runData.diff);
          if (Array.isArray(runData.tasks) && runData.tasks.length > 0) {
            setTasks(runData.tasks);
          }
          if (
            Array.isArray(runData.artifacts) &&
            runData.artifacts.length > 0 &&
            !hasServedArtifacts
          ) {
            setArtifacts(runData.artifacts);
          }
          if (runData.run) {
            const parsedRepo = repoFromUrl(runData.run.url);
            const realOwner = runData.run.owner ?? parsedRepo?.owner;
            const realRepo = runData.run.repo ?? parsedRepo?.repo;
            if (realOwner) setOwner(realOwner);
            if (realRepo) setRepo(realRepo);
            if (runData.run.baseSha) setBaseSha(runData.run.baseSha);
            else if (typeof runData.run.sha === "string" && runData.run.sha && runData.run.sha !== "HEAD") {
              setBaseSha(runData.run.sha);
            }
            if (runData.run.headSha) setHeadSha(runData.run.headSha);
          }
          if (!runData.outcome && (runData.phase === "report" || runData.phase === "final_check")) {
            setPacking(true);
          } else if (runData.outcome || runData.phase === "done") {
            setPacking(false);
          }
          if (runData.certificate) {
            const runCert = runData.certificate as KiroHandoffCertificate;
            setHandoffCertificate((prev) => mergeHandoffCertificates(runCert, prev));
          }
        }

        const parsed =
          eventsData && eventsData.length > 0
            ? parseEventsData(eventsData)
            : null;

        // When servedArtifacts is provided, keep recorded build-time checksums
        // from events separate from the disk checksums returned by /api/runs/[runId].
        if (hasServedArtifacts) {
          const runArts =
            Array.isArray(runData?.artifacts) && runData.artifacts.length > 0
              ? (runData.artifacts as ReliquaryArtifactItem[])
              : null;
          const recordedArts = parsed?.artifacts ?? null;
          if (runArts && eventsData && eventsData.length > 0) {
            const merged = runArts.map((runArt) => {
              const rec = recordedArts?.find(
                (r) =>
                  r.id === runArt.id ||
                  r.kind === runArt.kind ||
                  r.fileName === runArt.fileName
              );
              return {
                ...runArt,
                sha256: rec?.sha256 ?? null,
                size: rec?.size ?? null,
              };
            });
            setArtifacts(merged);
          } else if (runArts) {
            setArtifacts(runArts);
          } else if (recordedArts) {
            setArtifacts(recordedArts);
          }
        }

        // Supplement/fallback from events
        if (parsed) {
          if (!runData?.outcome && parsed.outcome !== undefined) {
            setOutcome(parsed.outcome);
          }
          if (parsed.outcome) {
            setPacking(false);
          }
          if (runData?.hidden === undefined && parsed.hidden !== undefined) {
            setHidden(parsed.hidden);
          }
          if (!runData?.reportCheck && parsed.reportCheck) {
            setReportCheckInfo(parsed.reportCheck);
          }
          if (parsed.baseSha && !runData?.run?.baseSha) {
            setBaseSha((prev) => (prev === "0000000" ? parsed.baseSha! : prev));
          }
          if (parsed.owner) setOwner((prev) => prev ?? parsed.owner);
          if (parsed.repo) setRepo((prev) => prev ?? parsed.repo);
          if (parsed.buildPassed !== undefined) {
            setEventBuildPassed(parsed.buildPassed);
          }
          if (parsed.testsPassed !== undefined) {
            setEventTestsPassed(parsed.testsPassed);
          }
          if (parsed.hasBuild !== undefined) {
            setEventHasBuild(parsed.hasBuild);
          }
          if ((!runData?.tasks || runData.tasks.length === 0) && parsed.tasks) {
            setTasks(Object.values(parsed.tasks));
          }
          if (
            !hasServedArtifacts &&
            (!runData?.artifacts || runData.artifacts.length === 0) &&
            parsed.artifacts
          ) {
            setArtifacts(parsed.artifacts);
          }
          if (runData?.phase === undefined && parsed.packing !== undefined) {
            setPacking(parsed.packing);
          }
          if (parsed.certificate) {
            setHandoffCertificate((prev) => mergeHandoffCertificates(prev, parsed.certificate));
          }
        }

        setLoading(false);
      } catch (err: unknown) {
        if (!cancelled) {
          setErrorMessage(
            err instanceof Error ? err.message : "Network error occurred while fetching run events."
          );
          setLoading(false);
        }
      }
    }

    fetchRunData();

    return () => {
      cancelled = true;
    };
  }, [runId, initialOutcome, propBeforeAfterRows, initialEvents, hasServedArtifacts]);

  // Plain words for loading state
  if (loading) {
    return (
      <div
        className="crypt-panel crypt-enter rounded-2xl p-12 text-center font-mono space-y-3"
        data-testid="reliquary-loading"
        data-ui-element="reliquary-view"
        data-ui-state="loading"
      >
        <div className="inline-block w-6 h-6 border-2 border-[var(--kiro-purple)]/30 border-t-[var(--kiro-purple)] rounded-full animate-spin" />
        <p className="text-sm text-parchment">
          Loading relics for run {runId}...
        </p>
      </div>
    );
  }

  // Requirement 38.13: When the Admin has hidden the run, show "Removed by the owner"
  if (hidden) {
    return (
      <div
        className="crypt-panel crypt-enter rounded-2xl p-12 text-center font-mono space-y-3"
        data-testid="reliquary-hidden"
        data-ui-element="reliquary-view"
        data-ui-state="error"
      >
        <StateGlyph family="idle" variant="lock" className="w-8 h-8 mx-auto" />
        <h2 className="text-lg font-semibold text-bone">
          Removed by the owner
        </h2>
        <p className="text-xs text-dust">
          This run record has been marked hidden by the administrator.
        </p>
      </div>
    );
  }

  // Plain words for error state
  if (errorMessage) {
    return (
      <div
        className="crypt-panel crypt-enter rounded-2xl border-[var(--crimson-seal-border)] p-12 text-center font-mono space-y-4"
        data-testid="reliquary-error"
        data-ui-element="reliquary-view"
        data-ui-state="error"
      >
        <StateGlyph family="fail" variant="seal-broken" className="w-8 h-8 mx-auto" />
        <h2 className="text-lg font-semibold text-[var(--state-fail-fg)]">
          {errorMessage}
        </h2>
        <p className="text-xs text-ash">
          Unable to display run artifacts. Plain words: verify the run ID and try again.
        </p>
        <div className="flex flex-wrap justify-center gap-3 pt-1">
          <Link
            href={routes.history()}
            transitionTypes={["ritual-back"]}
            className="crypt-btn-ghost px-4 py-2 rounded-xl text-xs"
          >
            Open History
          </Link>
          <Link
            href={routes.gate()}
            transitionTypes={["ritual-back"]}
            className="crypt-btn-ghost px-4 py-2 rounded-xl text-xs"
          >
            Return to Gate
          </Link>
        </div>
      </div>
    );
  }

  // Determine merged tasks count
  const effectiveTasks = tasks ?? [];
  const mergedTasks = effectiveTasks.filter((t) => t.state === "merged");
  const noTasksMerged = effectiveTasks.length > 0 && mergedTasks.length === 0;

  // Derive pass/fail status for outcome banner calculation without assuming missing checks passed
  const buildRow = beforeAfterRows?.find((r) => r.key === "build");
  const testsRow = beforeAfterRows?.find((r) => r.key === "tests_repo");

  const buildStatus = buildRow?.after?.status?.toLowerCase();
  // A build step that does not exist ("not run (no build script)") is not a
  // failure: it is not applicable. Only a status that actually ran counts.
  const buildRecorded =
    buildStatus !== undefined &&
    buildStatus !== "not run" &&
    !buildStatus.includes("no build script");
  const buildPassed: boolean | undefined = buildRecorded
    ? buildStatus!.includes("pass")
    : eventBuildPassed;
  const testsStatus = testsRow?.after?.status?.toLowerCase();
  const testsPassed: boolean | undefined =
    testsStatus && testsStatus !== "not run"
      ? testsStatus.includes("pass")
      : eventTestsPassed;
  // `hasBuild: false` from the final check means the repository has no build
  // script, so there was nothing to build.
  const hasBuild: boolean | undefined =
    eventHasBuild ??
    (buildRecorded
      ? true
      : buildStatus?.includes("no build script")
      ? false
      : undefined);

  const outcomeBannerText = formatOutcomeBannerText(
    outcome,
    buildPassed,
    testsPassed,
    hasBuild
  );

  // Requirement 38.3: When outcome is partial, list what works and what does not from before/after table
  const normalizedOutcome = (outcome || "").toLowerCase();
  const outcomeDesc = describeOutcome(normalizedOutcome);
  const isPartial =
    normalizedOutcome === "partial" ||
    outcomeBannerText === describeOutcome("partial").label;

  const isResurrectedTone =
    outcomeBannerText === describeOutcome("resurrected").label ||
    normalizedOutcome === "healthy_already";
  const isAmberTone =
    isPartial ||
    normalizedOutcome === "resurrected_build_only" ||
    outcomeDesc.tone === "amber";
  // Repositories with no build script (`hasBuild === false`) have nothing to
  // build, so passing repository tests alone earns the verified seal.
  const buildSatisfiedForSeal =
    hasBuild === false ? buildPassed !== false : buildPassed === true;
  const hasVerifiedSeal = buildSatisfiedForSeal && testsPassed === true;
  const hasUnreportedVerification =
    (hasBuild !== false && buildPassed === undefined) ||
    testsPassed === undefined;

  const reliquaryUiState:
    | "loading"
    | "resurrected"
    | "partial"
    | "unresurrectable"
    | "failed"
    | "error" = !outcome
    ? "loading"
    : isResurrectedTone
    ? "resurrected"
    : isAmberTone
    ? "partial"
    : normalizedOutcome === "not_resurrected" || normalizedOutcome === "unresurrectable"
    ? "unresurrectable"
    : normalizedOutcome === "error"
    ? "error"
    : "failed";

  const worksList: string[] = [];
  const doesNotWorkList: string[] = [];

  if (beforeAfterRows && beforeAfterRows.length > 0) {
    for (const r of beforeAfterRows) {
      const aft = r.after;
      const s = aft.status.toLowerCase();
      if (s.includes("no build script")) {
        // A build step that does not exist is not applicable, never a failure.
        worksList.push(`${r.label}: not applicable (no build script)`);
      } else if (s.includes("pass") || s === "clean" || s === "present" || s === "modern") {
        worksList.push(`${r.label} passed`);
      } else if (s.includes("fail") || s === "error" || s === "missing") {
        doesNotWorkList.push(`${r.label} failed`);
      } else {
        doesNotWorkList.push(`${r.label}: ${aft.status}`);
      }
    }
  }
  // With no before/after rows recorded, both lists stay empty and the
  // breakdown says so; no step is assumed to have passed or failed.

  // The Step 5 bar only advertises finished artifacts once the outcome is
  // recorded and nothing is still packing; otherwise it hands back to the live
  // run so the user follows progress instead of a premature "ready" claim.
  const artifactsReady = Boolean(outcome) && !packing;
  const showDiffSection =
    !noTasksMerged &&
    (Boolean(diff && diff.trim().length > 0) || Boolean(hunks && hunks.length > 0));

  return (
    <div
      className="space-y-10 font-mono"
      data-testid="reliquary-view"
      data-ui-element="reliquary-view"
      data-ui-state={reliquaryUiState}
    >
      {artifactsReady ? (
        <StageActionBar
          testId="reliquary-next-step"
          stepLabel="Step 5 of 5 · Reliquary"
          tone="emerald"
          statusText="Resurrection artifacts are ready. Review the diff, download patches, or watch the full replay."
          primaryAction={
            <Link
              href={routes.replay(runId)}
              transitionTypes={["ritual-forward"]}
              className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
            >
              Watch Replay →
            </Link>
          }
          secondaryAction={
            <Link
              href={routes.gate()}
              transitionTypes={["ritual-back"]}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl whitespace-nowrap"
            >
              Resurrect Another Repo
            </Link>
          }
        />
      ) : (
        <StageActionBar
          testId="reliquary-next-step"
          stepLabel="Step 5 of 5 · Packing Reliquary"
          tone="amber"
          statusText="Final checks and artifacts are still being assembled. Return to the live run to follow progress."
          primaryAction={
            <Link
              href={routes.legion(runId)}
              transitionTypes={["ritual-back"]}
              className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
            >
              Return to Legion →
            </Link>
          }
        />
      )}

      {/* 1. Header & Outcome Banner */}
      <section className="space-y-4" data-testid="reliquary-header-section">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
            <h1 className="font-serif-ritual text-xl sm:text-2xl font-bold text-bone tracking-tight">
              {hasRepoMetadata && owner && repo ? `Reliquary - ${owner}/${repo}` : "Reliquary"}
            </h1>
            {hasRepoMetadata && (baseSha !== "0000000" || headSha !== "0000000") && (
              <span className="text-xs text-dust tabular-nums">
                {baseSha !== "0000000" ? baseSha.slice(0, 7) : ""}
                {headSha !== "0000000" ? ` → ${headSha.slice(0, 7)}` : ""}
              </span>
            )}
          </div>
          {packing && (
            <StatusPill
              tone="amber"
              pulse
              label="Packing the relics"
              testId="packing-badge"
            />
          )}
        </div>

        {/* Outcome Banner (Requirements 38.1 & 38.2) - wait until loaded or explicit initialOutcome */}
        {outcome && (
          <div
            className={`crypt-panel-engraved crypt-enter rounded-2xl px-5 py-4 min-h-[96px] flex flex-col justify-center ${
              isResurrectedTone
                ? "border-[var(--state-risen-border)] shadow-[var(--shadow-slab)] bg-[radial-gradient(80%_120%_at_0%_50%,rgba(16,185,129,0.14),transparent_65%)]"
                : isAmberTone
                ? "border-[var(--arcane-amber-border)] shadow-[var(--glow-amber)] bg-[radial-gradient(80%_120%_at_0%_50%,rgba(245,158,11,0.12),transparent_65%)]"
                : "border-[var(--crimson-seal-border)] shadow-[var(--glow-crimson)] bg-[radial-gradient(80%_120%_at_0%_50%,rgba(244,63,94,0.14),transparent_65%)]"
            }`}
            data-testid="reliquary-outcome-banner"
          >
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div
                  className={`crypt-well rounded-xl p-2.5 shrink-0 border ${
                    isResurrectedTone
                      ? "border-[var(--state-risen-border)] bg-[var(--state-risen-bg)]"
                      : isAmberTone
                      ? "border-[var(--arcane-amber-border)] bg-amber-950/30"
                      : "border-[var(--crimson-seal-border)] bg-rose-950/35"
                  }`}
                >
                  <SealBadge
                    variant={isResurrectedTone && !isAmberTone ? "check" : "shield"}
                    size={40}
                    stamp
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs uppercase tracking-wider text-ash font-semibold">
                      Outcome
                    </span>
                    {isResurrectedTone ? (
                      hasVerifiedSeal ? (
                        <StatusPill
                          tone="emerald"
                          label="Seal Verified"
                          icon={<StateGlyph family="risen" variant="seal" />}
                        />
                      ) : hasUnreportedVerification ? (
                        <StatusPill
                          tone="neutral"
                          label="Not reported"
                          icon={<StateGlyph family="idle" variant="dash" />}
                        />
                      ) : (
                        <StatusPill
                          tone="amber"
                          label="Partial Seal"
                          icon={<StateGlyph family="wait" variant="hourglass" />}
                        />
                      )
                    ) : isAmberTone ? (
                      <StatusPill
                        tone="amber"
                        label="Partial Seal"
                        icon={<StateGlyph family="wait" variant="hourglass" />}
                      />
                    ) : (
                      <StatusPill
                        tone="crimson"
                        label="Forensic Seal"
                        icon={<StateGlyph family="fail" variant="seal-broken" />}
                      />
                    )}
                  </div>
                  <h2
                    className="font-serif-ritual text-2xl sm:text-3xl font-bold tracking-tight text-bone"
                    data-testid="outcome-text"
                  >
                    {outcomeBannerText}
                  </h2>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Link
                  href={`/replay/${encodeURIComponent(runId)}`}
                  transitionTypes={["ritual-forward"]}
                  className="crypt-btn-primary crypt-btn-sm rounded-xl inline-flex items-center gap-1.5"
                >
                  <StateGlyph family="risen" variant="play" className="text-white" />
                  <span>Replay Run</span>
                </Link>
                <Link
                  href="/history"
                  transitionTypes={["ritual-back"]}
                  className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                >
                  History
                </Link>
              </div>
            </div>

            {noTasksMerged && (
              <div
                data-testid="reliquary-no-tasks-merged"
                className="mt-3 pt-3 border-t border-white/[0.08] flex items-center gap-2 text-xs text-[var(--state-wait-fg)]"
              >
                <StateGlyph family="wait" variant="hourglass" />
                <span>
                  No task merged during this run. There is no diff; only the Death Certificate and the run report are offered.
                </span>
              </div>
            )}

            {/* Requirement 38.3: What works and what does not for partial outcome */}
            {isPartial && (
              <div className="mt-4 pt-4 border-t border-[var(--arcane-amber-border)] space-y-3" data-testid="partial-breakdown">
                <div className="text-xs font-semibold uppercase tracking-wider text-[var(--state-wait-fg)]">
                  Partial Resurrection Breakdown
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono">
                  <div className="crypt-well rounded-xl space-y-1.5 p-4">
                    <div className="font-semibold text-[var(--state-risen-fg)]">What works:</div>
                    <ul
                      className="list-disc list-inside space-y-1 text-parchment"
                      data-testid="partial-works-list"
                    >
                      {worksList.length === 0 && <li>not recorded</li>}
                      {worksList.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                  <div className="crypt-well rounded-xl space-y-1.5 p-4">
                    <div className="font-semibold text-[var(--state-fail-fg)]">What does not:</div>
                    <ul
                      className="list-disc list-inside space-y-1 text-parchment"
                      data-testid="partial-does-not-work-list"
                    >
                      {doesNotWorkList.length === 0 && <li>not recorded</li>}
                      {doesNotWorkList.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {!outcome && noTasksMerged && (
          <div
            data-testid="reliquary-no-tasks-merged"
            className="crypt-notice crypt-notice--wait rounded-2xl p-4 text-xs font-mono text-[var(--state-wait-fg)]"
          >
            <StateGlyph family="wait" variant="hourglass" />
            <span>
              No task merged during this run. There is no diff; only the Death Certificate and the run report are offered.
            </span>
          </div>
        )}

        {/* The run has not ended: say so and point at the screen that follows it */}
        {!outcome && (
          <div
            data-testid="reliquary-in-progress"
            className="crypt-notice crypt-notice--wait crypt-enter rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs"
          >
            <div className="flex items-start gap-3">
              <StateGlyph family="wait" variant="hourglass" />
              <div className="space-y-1">
                <h2 className="text-sm font-bold text-bone">
                  {packing ? "The run is finishing" : "This run has no outcome yet"}
                </h2>
                <p className="text-ash">
                  {packing
                    ? "The final check and report are being written. The outcome appears here when the run ends."
                    : `The outcome, diff and downloads appear here when the run ends.${
                        runPhase ? ` Current phase: ${runPhase}.` : ""
                      }`}
                </p>
              </div>
            </div>
            <Link
              href={routes.run(runId)}
              transitionTypes={["ritual-back"]}
              className="crypt-btn-primary px-4 py-2 rounded-xl text-xs shrink-0"
            >
              Go to the run
            </Link>
          </div>
        )}

        {/* Push status notice (Requirement 38.14) */}
        {pushInfo?.enabled && (
          <div
            className="crypt-notice crypt-notice--risen rounded-2xl p-4 text-xs font-mono text-parchment"
            data-testid="reliquary-push-notice"
          >
            <StateGlyph family="risen" variant="check" />
            <div className="space-y-1.5">
              <div className="font-semibold text-bone">
                Fork Push Target: {pushInfo.targetFork || "Owner Fork"}
              </div>
              <div>
                Branch: <span className="crypt-well px-2 py-0.5 rounded text-[var(--state-risen-fg)]">graveyard/{runId}</span>
              </div>
              <div className="text-ash">
                The source repository is not touched.
              </div>
            </div>
          </div>
        )}

        {/* Model reading verification status (Requirement 38.15) */}
        {reportCheckInfo?.failed && (
          <div
            className="crypt-notice crypt-notice--fail rounded-2xl p-4 text-xs font-mono text-[var(--state-fail-fg)]"
            data-testid="reliquary-report-check-failed"
          >
            <StateGlyph family="fail" variant="cross" />
            <span>The model reading failed verification.</span>
          </div>
        )}
      </section>

      {/* 2. Before and After Table (Requirements 38.4 & 38.5) */}
      <section className="space-y-3 crypt-reveal" data-testid="section-verification">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-bone uppercase tracking-[0.16em]">
            01 · Verification (Before &amp; After)
          </h3>
        </div>
        <ReliquaryBeforeAfterTable rows={beforeAfterRows} />
      </section>

      {/* 3. Diff Browser (Requirement 38.6 & 38.11) - hidden when empty */}
      {showDiffSection && (
        <section className="space-y-3 crypt-reveal" data-testid="section-diff">
          <h3 className="text-xs font-semibold text-bone uppercase tracking-[0.16em]">
            02 · Diff Browser
          </h3>
          <ReliquaryDiffViewer
            diff={diff}
            hunks={hunks}
            noTasksMerged={noTasksMerged}
          />
        </section>
      )}

      {/* 4. Task Ledger (Requirement 38.7) */}
      <section className="space-y-3 crypt-reveal" data-testid="section-task-ledger">
        <h3 className="text-xs font-semibold text-bone uppercase tracking-[0.16em]">
          03 · Task Ledger
        </h3>
        <ReliquaryTaskLedger tasks={tasks} />
      </section>

      {/* 5. Artifact Downloads (Requirements 38.8, 38.10, 38.11, 38.12) */}
      <section className="space-y-3 crypt-reveal" data-testid="section-downloads">
        <h3 className="text-xs font-semibold text-bone uppercase tracking-[0.16em]">
          04 · Artifact Downloads
        </h3>
        <ReliquaryArtifactDownloads
          runId={runId}
          artifacts={artifacts}
          servedArtifacts={servedArtifacts}
          packing={packing}
          noTasksMerged={noTasksMerged}
        />
      </section>

      {/* 6. Open in Kiro handoff instructions (Requirement 38.9). Only shown when
          real repository metadata is available; placeholder fallbacks would
          produce broken clone/checkout commands. */}
      {hasRepoMetadata && owner && repo ? (
        <section className="crypt-reveal">
          <OpenInKiroHandoff
            owner={owner}
            repo={repo}
            baseSha={baseSha !== "0000000" ? baseSha : "BASE_SHA"}
            runId={runId}
            certificate={effectiveHandoffCertificate}
          />
        </section>
      ) : (
        <p
          data-testid="open-in-kiro-unavailable"
          className="crypt-panel rounded-2xl p-4 font-mono text-xs text-ash"
        >
          Open in Kiro handoff instructions are unavailable until the run records
          its repository.
        </p>
      )}

      {/* Footer */}
      <footer className="pt-2 pb-4 text-center text-xs text-dust font-mono">
        {GATE_FOOTER}
      </footer>
    </div>
  );
}

export default ReliquaryView;

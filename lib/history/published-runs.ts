import { type RunRecord, type RunStore } from "@/lib/runs/run-store";
import { EventStore, type EventEnvelope } from "@/lib/events/event-store";
import { parseRepoInput } from "@/lib/grimoire/normalize";
import { hasAdminPublishEvent, isRunRemoved } from "@/lib/history/run-visibility";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveRunArtifactDirs } from "@/lib/runtime/store-context";

export interface SkeletonInfo {
  role: string;
  agentName: string;
  agent: string;
  modelId: string;
  model: string;
  kiroCliVersion: string;
  version: string;
  sessionId: string;
  timestamp: number;
  ts: number;
  skeletonId: string | null;
}

/** One published run as served by `GET /api/history`, optionally with Kiro evidence. */
export interface PublishedRunRecord {
  runId: string;
  url: string;
  repository: string;
  repo: string;
  sha: string;
  phase: string;
  outcome: string | null;
  sandboxId: string | null;
  inviteCodeHash: string | null;
  queuePosition: number | null;
  caps: Record<string, unknown> | null;
  pushTargetFork: string | null;
  pushBranch: string | null;
  pushFlag: boolean;
  isPublished: true;
  isRemoved: boolean;
  metadata: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  date: string;
  skeletons?: SkeletonInfo[];
  events?: EventEnvelope[];
  /** The run report markdown, when the run's files carry it (engine version). */
  report?: string;
  /** Distinct model ids from `skeleton.raised` events, when recorded. */
  models?: string[];
}

export interface PublishedRunsOptions {
  /** Maximum number of runs to return; `null`/`undefined` returns every published run. */
  limit?: number | null;
  /** When `"kiro"`, each record carries its Skeleton evidence and source events. */
  fields?: string | null;
}

function formatRepository(url: string): string {
  try {
    const parsed = parseRepoInput(url);
    if (parsed.ok) {
      return `${parsed.owner}/${parsed.repo}`;
    }
  } catch {
    // Fallback
  }
  return url;
}

function extractKiroEvidence(
  run: RunRecord,
  eventStore: EventStore | null
): { skeletons: SkeletonInfo[]; events: EventEnvelope[] } {
  let events: EventEnvelope[] = [];
  if (eventStore) {
    try {
      events = eventStore.getEvents(run.runId, {
        kinds: ["run.started", "skeleton.raised"],
      });
    } catch {
      events = [];
    }
  }

  if (events.length === 0 && run.metadata && Array.isArray(run.metadata.events)) {
    events = run.metadata.events as EventEnvelope[];
  }

  const runStarted = events.find((e) => e.kind === "run.started");
  const runStartedData = (runStarted?.data ?? {}) as Record<string, unknown>;
  const runKiroVersion =
    typeof runStartedData.kiroCliVersion === "string"
      ? runStartedData.kiroCliVersion
      : typeof runStartedData.version === "string"
      ? runStartedData.version
      : typeof runStartedData.kiroVersion === "string"
      ? runStartedData.kiroVersion
      : "";

  const skeletonEvents = events.filter((e) => e.kind === "skeleton.raised");
  const skeletons: SkeletonInfo[] = [];

  for (const ev of skeletonEvents) {
    const d = (ev.data ?? {}) as Record<string, unknown>;
    const role = String(d.role ?? ev.actor ?? "");
    const agentName = String(d.agentName ?? d.agent ?? "");
    const modelId = String(d.modelId ?? d.model ?? "");
    const sessionId = String(d.sessionId ?? d.session_id ?? "");
    const kiroCliVersion = String(
      d.kiroCliVersion ?? d.version ?? d.kiroVersion ?? runKiroVersion ?? ""
    );
    const ts = typeof ev.ts === "number" ? ev.ts : run.createdAt;

    skeletons.push({
      role,
      agentName,
      agent: agentName,
      modelId,
      model: modelId,
      kiroCliVersion,
      version: kiroCliVersion,
      sessionId,
      timestamp: ts,
      ts,
      skeletonId: ev.skeletonId ?? ev.actor ?? null,
    });
  }

  if (skeletons.length === 0 && run.metadata && Array.isArray(run.metadata.skeletons)) {
    for (const item of run.metadata.skeletons as Array<Record<string, unknown>>) {
      const role = String(item.role ?? "");
      const agentName = String(item.agentName ?? item.agent ?? "");
      const modelId = String(item.modelId ?? item.model ?? "");
      const sessionId = String(item.sessionId ?? item.session_id ?? "");
      const kiroCliVersion = String(item.kiroCliVersion ?? item.version ?? "");
      const ts =
        typeof item.ts === "number"
          ? item.ts
          : typeof item.timestamp === "number"
          ? item.timestamp
          : run.createdAt;
      skeletons.push({
        role,
        agentName,
        agent: agentName,
        modelId,
        model: modelId,
        kiroCliVersion,
        version: kiroCliVersion,
        sessionId,
        timestamp: ts,
        ts,
        skeletonId: typeof item.skeletonId === "string" ? item.skeletonId : null,
      });
    }
  }

  return { skeletons, events };
}

/**
 * Reads the distinct model ids from a run's `skeleton.raised` events (or the
 * recorded metadata fallback). Returns an empty list when none was recorded.
 */
function extractRecordedModels(
  eventStore: EventStore | null,
  run: RunRecord
): string[] {
  const models: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      const model = value.trim();
      if (!models.includes(model)) models.push(model);
    }
  };
  if (eventStore) {
    try {
      const events = eventStore.getEvents(run.runId, { kinds: ["skeleton.raised"] });
      for (const ev of events) {
        const d = (ev.data ?? {}) as Record<string, unknown>;
        add(d.modelId ?? d.model);
      }
    } catch {
      // Fall through to metadata below.
    }
  }
  if (models.length === 0 && run.metadata && Array.isArray((run.metadata as any).skeletons)) {
    for (const item of (run.metadata as any).skeletons as Array<Record<string, unknown>>) {
      add(item.modelId ?? item.model);
    }
  }
  return models;
}

function extractReportRunId(markdown: string): string | null {
  const headingMatch = markdown.match(/^#\s*Run Report:\s*([^\r\n]+)/im);
  if (headingMatch?.[1]?.trim()) {
    return headingMatch[1].trim().replace(/^`|`$/g, "");
  }
  const fieldMatch = markdown.match(/Run ID:[\s*]*`?([0-9a-zA-Z._-]+)/i);
  if (fieldMatch?.[1]?.trim()) {
    return fieldMatch[1].trim();
  }
  return null;
}

/**
 * Reads the run report markdown from the run's artifact directories, when the
 * recorded bundle carries it. The engine version is parsed from this report by
 * the History card; nothing is invented when the file is absent.
 */
function extractRunReportMarkdown(run: RunRecord): string | null {
  const sharedOutputDir = path.resolve(process.cwd(), "output");
  for (const dir of resolveRunArtifactDirs(run.runId, run)) {
    const resolvedDir = path.resolve(dir);
    const candidate = path.resolve(resolvedDir, "report.md");
    if (!candidate.startsWith(resolvedDir + path.sep)) continue;
    try {
      if (fs.existsSync(candidate)) {
        const content = fs.readFileSync(candidate, "utf-8");
        const declaredRunId = extractReportRunId(content);
        if (declaredRunId && declaredRunId !== run.runId) {
          continue;
        }
        if (resolvedDir === sharedOutputDir && declaredRunId !== run.runId) {
          continue;
        }
        return content;
      }
    } catch {
      // Try the next candidate directory.
    }
  }
  return null;
}

/**
 * Lists the published runs served by `GET /api/history`, newest first, optionally
 * limited and optionally enriched with Kiro Skeleton evidence (`fields=kiro`).
 * This is the single in-process source shared by the route handler and the
 * server-rendered Built with Kiro page, so neither has to fetch over HTTP.
 */
export function listPublishedRuns(
  runStore: RunStore,
  eventStore: EventStore | null,
  options: PublishedRunsOptions = {}
): PublishedRunRecord[] {
  const db = (runStore as unknown as { db?: unknown }).db;

  const allRuns = runStore.listRuns();

  const publishedRuns: RunRecord[] = [];
  for (const run of allRuns) {
    if (hasAdminPublishEvent(run, eventStore, db)) {
      publishedRuns.push(run);
    }
  }

  // Order by createdAt descending (most recent first)
  publishedRuns.sort((a, b) => b.createdAt - a.createdAt);

  let limitedRuns = publishedRuns;
  const limit = options.limit;
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
    limitedRuns = publishedRuns.slice(0, limit);
  }

  const isKiro = options.fields === "kiro";

  return limitedRuns.map((run) => {
    const removed = isRunRemoved(run, eventStore, db);
    const repository = formatRepository(run.url);
    const date = new Date(run.createdAt).toISOString();
    const outcome = removed ? "Removed by the owner" : (run.outcome ?? null);

    // The report is small and always included: the History card parses the
    // engine version from it. Skeleton evidence stays behind fields=kiro.
    const reportMarkdown = extractRunReportMarkdown(run);
    // Model ids come from `skeleton.raised` events; only the distinct ids are
    // carried so the History card can show the real model without the full
    // skeleton evidence payload.
    const models = extractRecordedModels(eventStore, run);

    const baseRecord: PublishedRunRecord = {
      runId: run.runId,
      url: run.url,
      repository,
      repo: repository,
      sha: run.sha,
      phase: run.phase,
      outcome,
      sandboxId: run.sandboxId,
      inviteCodeHash: run.inviteCodeHash,
      queuePosition: run.queuePosition,
      caps: run.caps,
      pushTargetFork: run.pushTargetFork,
      pushBranch: run.pushBranch,
      pushFlag: run.pushFlag,
      isPublished: true,
      isRemoved: removed,
      metadata: run.metadata,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      date,
      models: models.length > 0 ? models : undefined,
      report: reportMarkdown ?? undefined,
    };

    if (isKiro) {
      const { skeletons, events } = extractKiroEvidence(run, eventStore);
      return {
        ...baseRecord,
        skeletons,
        events,
      };
    }

    return baseRecord;
  });
}

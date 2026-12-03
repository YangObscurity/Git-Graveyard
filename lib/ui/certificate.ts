// Assemble the Death Certificate the UI shows from what the run's event log
// recorded: the exhume.certificate event (base sha, healthy flag, failure
// classes, digest) and the command.result rows of the baseline.
//
// The certificate event does not carry the rows, so they come from the
// commands. A step with no recorded command is shown as "not run"; nothing is
// assumed to have passed.

import type {
  BaselineCommandRow,
  BaselineStepStatus,
  DeathCertificate,
  StepName,
} from "@/lib/exhume/death-certificate";
import type { PackageManager, SupportedLanguage } from "@/lib/exhume/types";
import type { RunCommand, RunView } from "./run-model";

type CertLanguage = SupportedLanguage | "unknown";

const STEP_NAMES: readonly StepName[] = ["version", "install", "retry", "build", "test"];

function asStep(step: string | undefined): StepName | null {
  return step && (STEP_NAMES as readonly string[]).includes(step)
    ? (step as StepName)
    : null;
}

function toRow(command: RunCommand, step: StepName): BaselineCommandRow {
  return {
    step,
    command: command.command,
    status: command.status as BaselineStepStatus,
    exitCode: command.exitCode ?? null,
    durationMs: command.durationMs,
    logRef: command.logRef,
    reason: command.reason,
    ruleId: command.ruleId,
    errorExcerpt: command.errorExcerpt,
    timedOut: command.timedOut,
    oomKilled: command.oomKilled,
  };
}

function notRun(step: StepName): BaselineCommandRow {
  return { step, command: "not recorded", status: "not run" };
}

function normalizeLanguage(value: string | null | undefined): CertLanguage | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "node" || trimmed === "python") return trimmed;
  return null;
}

function normalizePackageManager(value: string | null | undefined): PackageManager | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "npm" || trimmed === "pip" || trimmed === "poetry") return trimmed;
  return null;
}

function firstCommandToken(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? "";
  return first.split(/[/\\]/).pop()?.toLowerCase() ?? "";
}

function inferToolchainFromRows(rows: readonly BaselineCommandRow[]): {
  primaryLanguage: CertLanguage;
  packageManager: PackageManager;
} {
  let primaryLanguage: CertLanguage = "unknown";
  let packageManager: PackageManager = "unknown";

  for (const row of rows) {
    const cmd = row.command ?? "";
    const bin = firstCommandToken(cmd);
    if (!bin) continue;

    if (bin === "poetry") {
      return { primaryLanguage: "python", packageManager: "poetry" };
    }
    if (bin === "pip" || bin === "pip3") {
      primaryLanguage = "python";
      if (packageManager === "unknown") packageManager = "pip";
      continue;
    }
    if (bin === "python" || bin === "python3" || bin === "pytest") {
      if (primaryLanguage === "unknown") primaryLanguage = "python";
      if (packageManager === "unknown" && /\s-m\s+pip\b/.test(cmd)) {
        packageManager = "pip";
      }
      continue;
    }
    if (bin === "npm" || bin === "npx" || bin === "yarn" || bin === "pnpm") {
      if (primaryLanguage === "unknown") primaryLanguage = "node";
      if (packageManager === "unknown") packageManager = "npm";
      continue;
    }
    if (bin === "node" || bin === "tsc") {
      if (primaryLanguage === "unknown") primaryLanguage = "node";
    }
  }

  return { primaryLanguage, packageManager };
}

export function certificateFromRun(
  view: RunView,
  runId: string
): DeathCertificate | null {
  const meta = view.certificate;
  if (!meta) return null;

  const rows: BaselineCommandRow[] = [];
  for (const command of view.commands) {
    if (command.status === "running") continue;
    const step = asStep(command.step);
    if (step) rows.push(toRow(command, step));
  }

  const last = (step: StepName) => {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].step === step) return rows[i];
    }
    return undefined;
  };
  const retry = last("retry");
  const inferred = inferToolchainFromRows(rows);
  const primaryLanguage =
    normalizeLanguage(meta.primaryLanguage) ?? inferred.primaryLanguage;
  const packageManager =
    normalizePackageManager(meta.packageManager) ?? inferred.packageManager;

  return {
    schemaVersion: "v1",
    baseSha: meta.baseSha ?? "",
    runId,
    primaryLanguage,
    packageManager,
    createdAt: meta.recordedAt ? new Date(meta.recordedAt).toISOString() : "",
    healthy: meta.healthy,
    rows,
    runtimes: rows.filter((r) => r.step === "version"),
    install: last("install") ?? notRun("install"),
    ...(retry ? { retry } : {}),
    build: last("build") ?? notRun("build"),
    test: last("test") ?? notRun("test"),
    failureClasses: meta.failureClasses,
    failures: [],
    sha256: meta.sha256 ?? "",
  };
}

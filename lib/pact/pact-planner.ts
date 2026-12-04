// Stage 2 Pact Planner: prompt generation, planner session invocation,
// Death Certificate coverage verification, and Pact drafting/revision.
// Requirements: 12.1-12.17, 13.1-13.11, 15.3, 15.5

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isBonesetterWritablePath } from "../agents/bonesetter";
import {
  classifyCommand,
  removeQuotes,
  tokenizeSimpleCommand,
} from "../gateway/command-policy";
import {
  CLAUDE_OPUS_5_5_MODEL_ID,
  MODEL_TIER_OPUS,
} from "../agents/model-allowlist";
import type { EventInput, EventStore } from "../events/event-store";
import type { EventEmitterLike } from "../exhume/exhume-harness";
import type { DeathCertificate } from "../exhume/death-certificate";
import type { ExhumerTriageSessionOptions } from "../exhume/triage";
import type { Signal } from "../grimoire/types";
import {
  parsePact,
  type PactTask,
  type PactRole,
  type RuleId,
  type PactParseResult,
  type PactParseError,
} from "./pact-parser";
import { renderPact, type PactInput } from "./pact-renderer";
import {
  PactService,
  type CoverageVerificationResult,
  type DeathCertificateLike,
  type DeathCertificateFailure,
} from "./pact-service";

export type PlannerDeathCertificate =
  | DeathCertificate
  | DeathCertificateLike
  | {
      failures?: readonly (
        | DeathCertificateFailure
        | Record<string, unknown>
      )[];
      certificateHash?: string;
      [key: string]: unknown;
    };

export interface PactPlannerOptions {
  runId: string;
  deathCertificate: PlannerDeathCertificate;
  baseSha?: string;
  repoPath?: string;
  worktreeDir?: string;
  signals?: readonly Signal[] | unknown[];
  feedback?: string;
  revisionNotes?: string;
  previousPact?: string | readonly PactTask[] | PactInput;
  previousVersion?: number;
  pactVersion?: number;
  supervisor?: ExhumerTriageSessionOptions["supervisor"];
  sessionClient?: ExhumerTriageSessionOptions["sessionClient"];
  plannerRunner?: (
    prompt: string,
    context?: unknown
  ) => Promise<string | Record<string, unknown> | PactTask[]>;
  synthesizer?: (
    prompt: string,
    context?: unknown
  ) => Promise<string | Record<string, unknown> | PactTask[]>;
  eventStore?: EventEmitterLike | EventStore;
  emitEvent?: (event: EventInput) => void | Promise<void>;
  events?: EventInput[];
  pactPath?: string;
  writePact?: boolean;
  draftId?: string;
  eventKind?: string;
  enforceNonRemovable?: boolean;
  /**
   * Re-plan mode: a fully-formed revision prompt built from the real failure
   * evidence. When set (and `isRevision`), it replaces the default revision
   * prompt so the Planner sees the failed task, its rejection reasons, the
   * failing command tail, merged tasks, and the repository file list.
   */
  revisionPrompt?: string;
  /**
   * Re-plan mode: accept the optional `- supersedes:` metadata bullet in the
   * Planner's reply. Only set for re-plan output; an initial Pact never sets it.
   */
  allowSupersedes?: boolean;
  /**
   * Re-plan mode: the tasks the DeathCertificate coverage check runs over. The
   * re-plan reply only carries the additional tasks, so coverage is verified
   * against the union of the already-merged tasks and the added tasks.
   */
  coverageTasks?: readonly PactTask[];
  /**
   * Re-plan mode: existing task ids that are valid external dependency targets
   * (e.g. merged tasks). Kept distinct from `existingTaskIds` / `coverageTasks`
   * so added tasks cannot depend on an unreplaced failed task.
   */
  allowedExternalDependencyIds?: readonly string[];
  /**
   * Re-plan mode: existing ids that have not merged. A reply that reuses one of
   * them with a changed task is a revised retry of it: it gets the next new id
   * and supersedes the original, instead of being dropped as an echo.
   */
  replaceableTaskIds?: readonly string[];
  [key: string]: unknown;
}

export interface PactDraftResult {
  ok: true;
  draftId: string;
  sha256: string;
  markdown: string;
  tasks: PactTask[];
  version: number;
  coverage: CoverageVerificationResult;
  filePath?: string;
  modelVerified?: boolean;
}

export class PactPlannerError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(message: string, code = "PACT_PLANNER_ERROR", details?: unknown) {
    super(message);
    this.name = "PactPlannerError";
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, PactPlannerError.prototype);
  }
}

export class PactPlannerModelError extends PactPlannerError {
  constructor(message: string) {
    super(message, "PACT_PLANNER_MODEL_ERROR");
    this.name = "PactPlannerModelError";
    Object.setPrototypeOf(this, PactPlannerModelError.prototype);
  }
}

export class PactPlannerGrammarError extends PactPlannerError {
  constructor(message: string, details?: unknown) {
    super(message, "PACT_PLANNER_GRAMMAR_ERROR", details);
    this.name = "PactPlannerGrammarError";
    Object.setPrototypeOf(this, PactPlannerGrammarError.prototype);
  }
}

export class PactPlannerCoverageError extends PactPlannerError {
  readonly coverageResult: CoverageVerificationResult;
  constructor(message: string, coverageResult: CoverageVerificationResult) {
    super(message, "PACT_PLANNER_COVERAGE_ERROR", coverageResult);
    this.name = "PactPlannerCoverageError";
    this.coverageResult = coverageResult;
    Object.setPrototypeOf(this, PactPlannerCoverageError.prototype);
  }
}

/**
 * Verifies DeathCertificate failure coverage via PactService.
 * Maps every failure in deathCertificate to at least one task.
 */
export function verifyDeathCertificateCoverage(
  tasks: PactTask[],
  deathCertificate?: PlannerDeathCertificate | null
): CoverageVerificationResult {
  const dummy = new PactService({
    runStore: {} as any,
    eventStore: {} as any,
  });

  const rawFailures = (deathCertificate?.failures ?? []) as readonly Record<
    string,
    unknown
  >[];
  const normalizedFailures: DeathCertificateFailure[] = rawFailures.map((f) => ({
    ruleId: typeof f.ruleId === "string" ? f.ruleId : undefined,
    id: typeof f.id === "string" ? f.id : undefined,
    file:
      typeof f.file === "string"
        ? f.file
        : typeof f.ref === "string"
          ? f.ref
          : undefined,
    line: typeof f.line === "number" ? f.line : undefined,
    description:
      typeof f.description === "string"
        ? f.description
        : typeof f.message === "string"
          ? f.message
          : undefined,
    message: typeof f.message === "string" ? f.message : undefined,
    stage:
      typeof f.stage === "string"
        ? f.stage
        : typeof f.step === "string"
          ? f.step
          : undefined,
  }));

  const adaptedCert: DeathCertificateLike = {
    ...(deathCertificate as Record<string, unknown>),
    failures: normalizedFailures,
  };

  return dummy.verifyFailureCoverage(tasks, adaptedCert);
}

// Monkey-patch static and instance methods onto PactService
if (!(PactService as any).verifyDeathCertificateCoverage) {
  (PactService as any).verifyDeathCertificateCoverage = verifyDeathCertificateCoverage;
}
if (!(PactService.prototype as any).verifyDeathCertificateCoverage) {
  (PactService.prototype as any).verifyDeathCertificateCoverage = function (
    tasks: PactTask[],
    deathCertificate?: DeathCertificateLike | null
  ) {
    return this.verifyFailureCoverage(tasks, deathCertificate);
  };
}

/**
 * Verifies that the supervisor matches the Planner assigned tier (Claude Opus 5.5).
 */
export function verifyPlannerSupervisor(
  supervisor?: ExhumerTriageSessionOptions["supervisor"]
): { ok: boolean; modelId: string | null; error?: string } {
  if (!supervisor) {
    return { ok: true, modelId: CLAUDE_OPUS_5_5_MODEL_ID };
  }

  if (typeof supervisor.getVerifiedModel === "function") {
    const activeModel = supervisor.getVerifiedModel();
    if (!activeModel) {
      return {
        ok: false,
        modelId: null,
        error: "Supervisor returned null or empty model ID",
      };
    }
    const isOpus =
      activeModel === CLAUDE_OPUS_5_5_MODEL_ID ||
      activeModel === MODEL_TIER_OPUS ||
      activeModel.toLowerCase().includes("opus");
    if (!isOpus) {
      return {
        ok: false,
        modelId: activeModel,
        error: `Supervisor model "${activeModel}" does not match Planner assigned tier "${CLAUDE_OPUS_5_5_MODEL_ID}"`,
      };
    }
  }

  if (typeof supervisor.getVerifiedAgent === "function") {
    const activeAgent = supervisor.getVerifiedAgent();
    if (activeAgent && activeAgent.toLowerCase() !== "planner") {
      return {
        ok: false,
        modelId: null,
        error: `Supervisor agent "${activeAgent}" does not match Planner role "planner"`,
      };
    }
  }

  return { ok: true, modelId: CLAUDE_OPUS_5_5_MODEL_ID };
}

/**
 * Builds the prompt grounded in Death Certificate, repository path, and static analysis signals.
 */
export function buildPlannerPrompt(options: PactPlannerOptions): string {
  const dc = options.deathCertificate;
  const repoPath = options.worktreeDir ?? options.repoPath ?? "(unspecified)";
  const baseSha = options.baseSha ?? (dc as any)?.baseSha ?? "unknown";
  const failureClasses = (dc as any)?.failureClasses ?? [];
  const summary = (dc as any)?.summary ?? "";
  const signals = options.signals ?? [];
  const rawFailures = (dc?.failures ?? []) as readonly Record<string, unknown>[];
  const failureLines =
    rawFailures.length > 0
      ? rawFailures
          .map((f, i) => {
            const rule = f.ruleId ?? "UNKNOWN";
            const file = f.file ?? f.ref;
            const stage =
              typeof f.stage === "string"
                ? f.stage
                : typeof f.step === "string"
                  ? f.step
                  : undefined;
            const stageTag = !f.ruleId && stage ? ` (${stage})` : "";
            const desc = f.description ?? f.message ?? "failure";
            return `  ${i + 1}. [${rule}]${stageTag} ${file ? `in ${file}: ` : ""}${desc}`;
          })
          .join("\n")
      : "  None (baseline passed)";

  const signalLines =
    signals.length > 0
      ? (signals as any[])
          .map(
            (s, i) =>
              `  ${i + 1}. [${s.ruleId ?? "SIGNAL"}] ${s.message ?? JSON.stringify(s)}`
          )
          .join("\n")
      : "  None";

  const primaryLanguage =
    typeof (dc as any)?.primaryLanguage === "string" &&
    (dc as any).primaryLanguage.trim()
      ? (dc as any).primaryLanguage.trim()
      : "unknown";
  const packageManager =
    typeof (dc as any)?.packageManager === "string" &&
    (dc as any).packageManager.trim()
      ? (dc as any).packageManager.trim()
      : "unknown";
  const isPython =
    primaryLanguage.toLowerCase() === "python" ||
    packageManager.toLowerCase() === "pip" ||
    packageManager.toLowerCase() === "poetry";
  const recordedTestCmd =
    typeof (dc as any)?.test?.command === "string" &&
    (dc as any).test.command !== "not recorded"
      ? (dc as any).test.command
      : "";
  const acceptExample = isPython
    ? "python3 -m unittest"
    : "npm test";
  // Prefer the package manager the Death Certificate actually detected, when it
  // names one, so a Poetry project is told to use `poetry` rather than `pip`.
  const detectedPackageManager =
    packageManager.toLowerCase() !== "unknown" ? packageManager : "";

  return `# Role: Planner Skeleton
You are the Planner Skeleton. Your job is to draft the Pact (tasks.md) for Stage 2 (plan -> pact_review).
The repository suffered death and must be resurrected by Bonesetter and Soul-stitcher.

## Workspace Context
- Repository Path: ${repoPath}
- Base SHA: ${baseSha}
- Primary Language: ${primaryLanguage}
- Package Manager: ${packageManager}${recordedTestCmd ? `\n- Recorded Test Command: ${recordedTestCmd}` : ""}

## Death Certificate
- Failure Classes: ${Array.isArray(failureClasses) ? failureClasses.join(", ") : "none"}
- Summary: ${summary}
- Failures:
${failureLines}

## Static Analysis Signals
${signalLines}

## Sandbox Execution Constraints (unprivileged non-root)
Task containers run as an unprivileged non-root Linux user (uid != 0). There is no \`sudo\` and no write
access to the system package manager: \`apt-get install\`, \`apt install\`, and \`dpkg\` are NOT available.
- Never assign or prescribe \`sudo\`, \`apt-get install\`, \`apt install\`, or \`dpkg\` in task plans, \`- accept:\` checks, or acceptance commands.
- Prefer \`python3 -m unittest <test file>\`, \`python3 -m pytest <test file>\`, or \`npm test\` in \`- accept:\`. A \`python3 -c\` one-liner is only allowed when it holds nothing but \`import\`/\`from ... import\`/\`assert\`/\`print(...)\` statements (no \`os\`, \`subprocess\`, \`open\`, network or \`eval\`); never use \`node -e\`.
- Install dependencies with language-level package managers only (\`pip\` / \`npm\` / \`poetry\`${detectedPackageManager ? `, preferring the detected \`${detectedPackageManager}\`` : ""}), or fix source/test/config files or apply a repository workaround.
- If a required OS binary or system library is genuinely unavailable in the sandbox and cannot be installed with \`pip\`/\`npm\`/\`poetry\`, do not plan an OS install: the worker must call \`report_blocker\` with a non-empty \`text\` (the blocker details) and \`kind: "environment"\` — NEVER \`category: "environment"\`, because \`handleReportBlocker\` rejects a call that omits \`kind\` with \`INVALID_BLOCKER_KIND\`.

## Requirements for the Pact (tasks.md)
1. Every failure listed in the Death Certificate must be addressed by at least one task matching its ruleId (in \`rules:\`), its repository file path (in \`files:\`), or its step keyword (\`install\`, \`build\`, \`test\`, \`retry\`) in the task title.
   Always list the actual repository file paths to modify in \`files:\` — never list only a \`cmd:\` reference, because \`files:\` is enforced as the edit scope allow-list.
   Before finalizing \`files:\`, use your \`read\` tool to inspect the failing test/source file(s) referenced in \`Recorded Test Command\` or the Death Certificate so co-located defects (for example relative working-directory paths like a test that sets \`TEST_DIR = './'\`, test-runner assumptions, or Python 2/3 compatibility issues in those files) are included in \`files:\` on this initial Pact rather than omitted.
   For a failure without a ruleId (shown as [UNKNOWN]), include its step keyword in the task title (e.g., "test", "build", "install") or, if it names a repository file path, include that path in \`files:\`.
2. Roles must be strictly either "bonesetter" (ONLY for root manifest/lockfile-only tasks: package.json, package-lock.json, yarn.lock, pnpm-lock.yaml, requirements.txt, pyproject.toml, Pipfile, Pipfile.lock, poetry.lock, npm-shrinkwrap.json) or "soul-stitcher" (for source, test, setup.py, nested paths, or mixed manifest+code edits). Never assign "bonesetter" to a task that edits .py/.js/.ts or nested paths.
3. If an earlier "bonesetter" manifest task has a downstream "soul-stitcher" task repairing broken source or test code, set \`- accept:\` on the "bonesetter" task to verify the dependency install (for example \`pip install -r requirements.txt\` or \`npm install --ignore-scripts\`), not the downstream test suite.
4. Include non-removable requirements:
   - Grimoire syntax/gate task
   - Warden final check task
   - Scribe report task
5. Output must follow standard Pact markdown format:
   - [ ] T1. <Title>
     - role: <bonesetter|soul-stitcher>
     - depends: <T0, ... or empty>
     - files: <path1, path2>
     - accept: <acceptance command e.g. ${acceptExample}>
     - hard: <yes|no>
     - rules: <M1, M2, ...>
`;
}

/**
 * Builds the follow-up message sent once when the first Pact fails grammar validation.
 * Quotes the parser error and restates the task grammar rules enforced by parsePact.
 */
export function buildGrammarRetryPrompt(
  errorMessage: string,
  options?: {
    isRevision?: boolean;
    allowSupersedes?: boolean;
    existingTaskIds?: readonly string[];
    allowedExternalDependencyIds?: readonly string[];
  }
): string {
  if (options?.isRevision && options.existingTaskIds && options.existingTaskIds.length > 0) {
    let maxExisting = 0;
    for (const id of options.existingTaskIds) {
      const m = /^T(\d+)$/.exec(id);
      if (m) maxExisting = Math.max(maxExisting, parseInt(m[1], 10));
    }
    const allowedDeps = options.allowedExternalDependencyIds ?? options.existingTaskIds;
    const depRule =
      allowedDeps.length > 0
        ? `\`- depends:\` may only name valid existing task IDs (${allowedDeps.join(", ")}) or other new tasks in this reply, or be left empty. Dependencies must not form a cycle.`
        : `\`- depends:\` may only name other new tasks in this reply, or be left empty. Dependencies must not form a cycle.`;
    const supersedesRule = options.allowSupersedes
      ? `\n   - \`- supersedes:\` should name the failed/blocked task IDs that the added task replaces.`
      : "";
    return `Your Pact revision failed grammar validation with this parser error:
> ${errorMessage}

Output ONLY the ADDITIONAL tasks again, fixing the error while following these exact re-plan grammar rules:
1. Task headers must use \`- [ ] T<n>. <Title>\` with new, unique task IDs continuing after T${maxExisting} (starting at T${maxExisting + 1}) and a non-empty title.
2. Every task must include all 6 metadata bullets (\`role\`, \`depends\`, \`files\`, \`accept\`, \`hard\`, \`rules\`) with no unknown or duplicate keys:
   - \`- role:\` must be strictly \`bonesetter\` or \`soul-stitcher\`.
   - ${depRule}
   - \`- files:\` must list one or more repository-relative file paths (non-empty, not outside the repo).
   - \`- accept:\` must be a non-empty allowed acceptance command.
   - \`- hard:\` must be \`yes\` or \`no\`.
   - \`- rules:\` must cite only valid rule IDs (\`M1\` through \`M6\`) or be empty.${supersedesRule}`;
  }

  return `Your Pact failed grammar validation with this parser error:
> ${errorMessage}

Output the complete Pact (tasks.md) again, fixing the error while following these exact grammar rules:
1. Task headers must use \`- [ ] T<n>. <Title>\` with unique \`T<n>\` task IDs (for example \`T1\`, \`T2\`) and a non-empty title.
2. Every task must include all 6 metadata bullets (\`role\`, \`depends\`, \`files\`, \`accept\`, \`hard\`, \`rules\`) with no unknown or duplicate keys:
   - \`- role:\` must be strictly \`bonesetter\` or \`soul-stitcher\`.
   - \`- depends:\` may only name task IDs defined in this same Pact (never reference an undefined task ID), or be left empty. Dependencies must not form a cycle.
   - \`- files:\` must list one or more repository-relative file paths (non-empty, not outside the repo).
   - \`- accept:\` must be a non-empty allowed acceptance command.
   - \`- hard:\` must be \`yes\` or \`no\`.
   - \`- rules:\` must cite only valid rule IDs (\`M1\` through \`M6\`) or be empty.`;
}

/**
 * Builds the follow-up message sent once when the first Pact leaves failures uncovered.
 * It names each uncovered failure by the reference the coverage check matches on.
 */
export function buildCoverageRetryPrompt(
  uncoveredFailures: ReadonlyArray<{
    ruleId?: string;
    file?: string;
    description?: string;
    message?: string;
    stage?: string;
    step?: string;
  }>
): string {
  const lines = uncoveredFailures
    .map((f, i) => {
      const stage = f.stage ?? f.step;
      const ref = f.ruleId
        ? `rule ${f.ruleId}`
        : f.file?.startsWith("cmd:") && stage
          ? `step "${stage}" (ref ${f.file})`
          : f.file
            ? `${f.file.startsWith("cmd:") ? "ref" : "file"} ${f.file}`
            : stage
              ? `step "${stage}"`
              : "unknown";
      const text = f.description ?? f.message;
      return `  ${i + 1}. ${ref}${text ? ` (${text})` : ""}`;
    })
    .join("\n");

  return `Your Pact does not cover all Death Certificate failures. Uncovered:
${lines}

Output the complete Pact (tasks.md) again, keeping the existing tasks and adding or extending tasks so every uncovered failure is covered.
Match each failure by its rule in \`rules:\`, by its step keyword ("test", "build", "install", "retry") in the task title for command failures, or by its repository file path in \`files:\`.
Always keep the real repository file paths to modify in \`files:\` (never replace them with only a \`cmd:\` reference).`;
}

/**
 * Builds the revision prompt grounded in Death Certificate, previous Pact, and user feedback.
 */
export function buildPlannerRevisionPrompt(options: PactPlannerOptions): string {
  const basePrompt = buildPlannerPrompt(options);
  const feedback = options.feedback ?? options.revisionNotes ?? "(none)";
  const prevPact =
    typeof options.previousPact === "string"
      ? options.previousPact
      : options.previousPact
        ? renderPact(options.previousPact as any)
        : "(none)";

  return `${basePrompt}

## Revision Request
User Feedback / Revision Notes:
${feedback}

Previous Pact:
\`\`\`markdown
${prevPact}
\`\`\`

Please revise the Pact according to the user feedback while still ensuring all Death Certificate failures and non-removable requirements are covered.
`;
}

/**
 * Extracts and validates Pact tasks from raw output (string, JSON, markdown, or object).
 */
export function extractAndParsePact(
  raw: unknown,
  options?: {
    allowSupersedes?: boolean;
    existingTaskIds?: readonly string[];
    allowedExternalDependencyIds?: readonly string[];
    replaceableTasks?: readonly PactTask[];
  }
): {
  markdown: string;
  tasks: PactTask[];
} {
  let text = "";

  if (typeof raw === "string") {
    text = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.markdown === "string") {
      text = obj.markdown;
    } else if (typeof obj.text === "string") {
      text = obj.text;
    } else if (typeof obj.content === "string") {
      text = obj.content;
    } else if (Array.isArray(obj.tasks) || Array.isArray(raw)) {
      text = renderPact(raw as any);
    } else {
      text = JSON.stringify(raw);
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) || (parsed && Array.isArray(parsed.tasks))) {
        text = renderPact(parsed);
      } else if (parsed && typeof parsed.markdown === "string") {
        text = parsed.markdown;
      }
    } catch {
      // Not JSON, continue with markdown parsing
    }
  }

  // Extract from markdown code fences if present
  const codeBlockMatch = text.match(/```(?:markdown|tasks)?\s*([\s\S]*?)```/);
  const candidateText = codeBlockMatch ? codeBlockMatch[1].trim() : text.trim();

  let parseResult = parsePact(candidateText, {
    allowSupersedes: options?.allowSupersedes,
    existingTaskIds: options?.existingTaskIds,
  });
  if (!parseResult.ok && codeBlockMatch) {
    // Fall back to parsing the full text if fenced block extraction didn't parse
    const fullResult = parsePact(text, {
      allowSupersedes: options?.allowSupersedes,
      existingTaskIds: options?.existingTaskIds,
    });
    if (fullResult.ok) {
      parseResult = fullResult;
    }
  }

  if (!parseResult.ok) {
    const errMsg = parseResult.errors
      .map((e) => `[line ${e.line}] ${e.message}`)
      .join("; ");
    throw new PactPlannerGrammarError(
      `Planner produced unparseable Pact: ${errMsg}`,
      parseResult.errors
    );
  }

  // Re-plan grammar rule: added task ids must be new and continue after the
  // highest existing id. A collision (or a non-continuing id) is a grammar error
  // so the live session's grammar retry can correct it.
  const existingTaskIds = options?.existingTaskIds;
  if (existingTaskIds && existingTaskIds.length > 0) {
    const existing = new Set(existingTaskIds);
    let maxExisting = 0;
    for (const id of existingTaskIds) {
      const m = /^T(\d+)$/.exec(id);
      if (m) {
        maxExisting = Math.max(maxExisting, parseInt(m[1], 10));
      }
    }
    // A Planner handed the previous Pact often echoes it back before its new
    // tasks. Existing ids are already scheduled, so an unchanged echo is
    // dropped, not treated as an error. An unmerged task echoed with changed
    // files, acceptance or title is a revised retry: it takes a new id and
    // supersedes the original.
    const replaceable = new Map(
      (options?.replaceableTasks ?? []).map((t) => [t.id, t] as const)
    );
    const normDeps = (t: PactTask): string =>
      [...(t.dependencies ?? t.depends ?? t.dependsOn ?? [])].sort().join("\n");
    const sameTask = (a: PactTask, b: PactTask): boolean =>
      a.title.trim() === b.title.trim() &&
      a.role === b.role &&
      Boolean(a.hard) === Boolean(b.hard) &&
      (a.acceptanceCommand || a.accept) === (b.acceptanceCommand || b.accept) &&
      [...a.files].sort().join("\n") === [...b.files].sort().join("\n") &&
      normDeps(a) === normDeps(b);
    let nextNum =
      Math.max(
        maxExisting,
        ...parseResult.tasks
          .filter((t) => !existing.has(t.id))
          .map((t) => Number(/^T(\d+)$/.exec(t.id)?.[1] ?? 0))
      ) + 1;
    const renamed = new Map<string, string>();
    const revised: PactTask[] = [];
    for (const t of parseResult.tasks) {
      const original = replaceable.get(t.id);
      if (!original || sameTask(t, original)) continue;
      const newId = `T${nextNum++}`;
      renamed.set(t.id, newId);
      const sup = new Set(
        String(t.supersedes ?? "")
          .split(/[\s,]+/)
          .filter((id) => id.length > 0 && id !== t.id)
      );
      sup.add(t.id);
      revised.push({ ...t, id: newId, supersedes: [...sup].join(", ") });
    }
    const remap = (ids: string[]): string[] =>
      ids.map((id) => renamed.get(id) ?? id).filter((id, i, arr) => arr.indexOf(id) === i);
    const fresh = [
      ...revised,
      ...parseResult.tasks.filter((t) => !existing.has(t.id)),
    ].map((t) => {
      const deps = remap(t.dependencies).filter((id) => id !== t.id);
      return renamed.size === 0
        ? t
        : { ...t, dependencies: deps, depends: deps, dependsOn: deps };
    });
    const invalid = fresh.filter((t) => {
      const m = /^T(\d+)$/.exec(t.id);
      return m ? parseInt(m[1], 10) <= maxExisting : true;
    });
    if (invalid.length > 0) {
      throw new PactPlannerGrammarError(
        `Re-plan task id must be new and continue after the highest existing id ` +
          `(T${maxExisting}): ${invalid.map((t) => t.id).join(", ")}`
      );
    }
    if (fresh.length === 0) {
      throw new PactPlannerGrammarError(
        `Re-plan added no task: every id (${parseResult.tasks.map((t) => t.id).join(", ")}) ` +
          `already exists. Reply with ADDITIONAL tasks only; ids must be new and continue ` +
          `after the highest existing id (T${maxExisting}), starting at T${maxExisting + 1}.`
      );
    }
    if (options?.allowedExternalDependencyIds) {
      const allowedDeps = new Set<string>([
        ...options.allowedExternalDependencyIds,
        ...fresh.map((t) => t.id),
      ]);
      for (const t of fresh) {
        const badDep = t.dependencies.find((depId) => !allowedDeps.has(depId));
        if (badDep) {
          throw new PactPlannerGrammarError(
            `Re-plan task ${t.id} depends on unavailable task '${badDep}'. Depend only on merged tasks or tasks added in this revision.`
          );
        }
      }
    }
    return {
      markdown: renderPact(fresh),
      tasks: fresh,
    };
  }

  return {
    markdown: renderPact(parseResult.tasks),
    tasks: parseResult.tasks,
  };
}

/**
 * Pure deterministic synthesizer creating a valid Pact that covers all Death Certificate failures.
 */
export function synthesizeDefaultPact(options: PactPlannerOptions): {
  markdown: string;
  tasks: PactTask[];
} {
  const dc = options.deathCertificate;
  const rawFailures = (dc?.failures ?? []) as readonly Record<string, unknown>[];
  const primaryLanguage =
    typeof (dc as any)?.primaryLanguage === "string"
      ? (dc as any).primaryLanguage.trim().toLowerCase()
      : "unknown";
  const packageManager =
    typeof (dc as any)?.packageManager === "string"
      ? (dc as any).packageManager.trim().toLowerCase()
      : "unknown";
  const recordedTestCmd =
    typeof (dc as any)?.test?.command === "string" &&
    (dc as any).test.command !== "not recorded"
      ? (dc as any).test.command
      : "";
  const isPython =
    primaryLanguage === "python" ||
    packageManager === "pip" ||
    packageManager === "poetry" ||
    /\b(?:pytest|unittest)\b/i.test(recordedTestCmd);
  const defaultManifestFile = isPython ? "requirements.txt" : "package.json";
  const defaultSourceFile = isPython ? "main.py" : "index.js";
  const defaultAcceptCmd = isPython
    ? recordedTestCmd && /\b(?:pytest|unittest|python3?)\b/i.test(recordedTestCmd)
      ? recordedTestCmd.replace(/^python(?=\s)/, "python3")
      : "python3 -m unittest"
    : "npm test";
  const tasks: PactTask[] = [];
  let taskCounter = 1;

  for (const f of rawFailures) {
    const id = `T${taskCounter++}`;
    const rawRule = typeof f.ruleId === "string" ? f.ruleId.trim() : "";
    const ruleId = /^M[1-6]$/.test(rawRule) ? (rawRule as RuleId) : undefined;
    const stage =
      typeof f.stage === "string"
        ? f.stage
        : typeof f.step === "string"
          ? f.step
          : undefined;
    const rawFile =
      (typeof f.file === "string" && !f.file.startsWith("cmd:") ? f.file : undefined) ??
      (typeof f.ref === "string" && !f.ref.startsWith("cmd:") ? f.ref : undefined);
    const defaultForFailure =
      stage === "install" || stage === "retry" ? defaultManifestFile : defaultSourceFile;
    const file = rawFile ?? defaultForFailure;
    const rawDesc =
      (f.description as string | undefined) ??
      (f.message as string | undefined) ??
      `Fix ${ruleId ?? stage ?? "test"} failure in ${file}`;
    const desc =
      stage &&
      !new RegExp(`\\b${stage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(
        rawDesc
      )
        ? `Fix ${stage}: ${rawDesc}`
        : rawDesc;
    const isBonesetter = isBonesetterWritablePath(file);
    const role: PactRole = isBonesetter ? "bonesetter" : "soul-stitcher";
    const depends = taskCounter > 2 ? [`T${taskCounter - 2}`] : [];

    tasks.push({
      id,
      title: desc,
      role,
      dependencies: depends,
      depends,
      dependsOn: depends,
      files: [file],
      filesInScope: [file],
      acceptanceCommand: defaultAcceptCmd,
      accept: defaultAcceptCmd,
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      ruleIds: ruleId ? [ruleId] : [],
      rules: ruleId ? [ruleId] : [],
      line: taskCounter,
    });
  }

  if (tasks.length === 0) {
    tasks.push({
      id: "T1",
      title: "Verify baseline healthy repository",
      role: "bonesetter",
      dependencies: [],
      depends: [],
      dependsOn: [],
      files: [defaultManifestFile],
      filesInScope: [defaultManifestFile],
      acceptanceCommand: defaultAcceptCmd,
      accept: defaultAcceptCmd,
      hard: false,
      hardFlag: false,
      hardRaw: "no",
      ruleIds: [],
      rules: [],
      line: 1,
    });
    taskCounter = 2;
  }

  const prevId = tasks[tasks.length - 1].id;
  const gateId = `T${taskCounter++}`;
  tasks.push({
    id: gateId,
    title: "Run Grimoire syntax gate",
    role: "soul-stitcher",
    dependencies: [prevId],
    depends: [prevId],
    dependsOn: [prevId],
    files: [defaultManifestFile],
    filesInScope: [defaultManifestFile],
    acceptanceCommand: defaultAcceptCmd,
    accept: defaultAcceptCmd,
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    ruleIds: [],
    rules: [],
    line: taskCounter,
  });

  const wardenId = `T${taskCounter++}`;
  tasks.push({
    id: wardenId,
    title: "Execute Warden final check",
    role: "soul-stitcher",
    dependencies: [gateId],
    depends: [gateId],
    dependsOn: [gateId],
    files: [defaultManifestFile],
    filesInScope: [defaultManifestFile],
    acceptanceCommand: defaultAcceptCmd,
    accept: defaultAcceptCmd,
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    ruleIds: [],
    rules: [],
    line: taskCounter,
  });

  const scribeId = `T${taskCounter++}`;
  tasks.push({
    id: scribeId,
    title: "Generate Scribe report",
    role: "soul-stitcher",
    dependencies: [wardenId],
    depends: [wardenId],
    dependsOn: [wardenId],
    files: ["spec/report.md"],
    filesInScope: ["spec/report.md"],
    acceptanceCommand: defaultAcceptCmd,
    accept: defaultAcceptCmd,
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    ruleIds: [],
    rules: [],
    line: taskCounter,
  });

  const markdown = renderPact(tasks);
  return { markdown, tasks };
}

async function emitPlannerEvent(
  options: PactPlannerOptions,
  event: EventInput
): Promise<void> {
  if (typeof options.emitEvent === "function") {
    await options.emitEvent(event);
  }
  if (Array.isArray(options.events)) {
    options.events.push(event);
  }
  if (options.eventStore) {
    try {
      if (typeof (options.eventStore as any).append === "function") {
        await (options.eventStore as any).append(event);
      } else if (typeof (options.eventStore as any).emit === "function") {
        await (options.eventStore as any).emit(event);
      }
    } catch {
      // graceful event handling
    }
  }
}

/**
 * Core orchestration logic for generatePactWithPlanner and revisePactWithPlanner.
 */
const INLINE_PYTHON_ACCEPT =
  /(?:^|[\s;&|(])(?:python(?:\d+(?:\.\d+)?)?)\s+(?:-[A-Za-z]*\s+)*-[A-Za-z]*c\b/;
const INLINE_NODE_ACCEPT = /(?:^|[\s;&|(])node\s+(?:-[A-Za-z]*\s+)*-(?:e|p|-eval|-print)\b/;
const PYTHON_TEST_FILE = /(?:^|\/)(?:test_[^/]*|[^/]*_test|[^/]*_unittest|tests?)\.py$/i;

/**
 * Returns the allowlisted replacement for an inline-interpreter acceptance
 * command, or `null` when the command is fine as written.
 */
export interface InlineAcceptRewriteOptions {
  /** Worktree the command runs in; lets allowlisted smoke checks stay as written. */
  worktreeRoot?: string;
  /** The project's recorded test command; picks pytest over unittest when it uses pytest. */
  recordedTestCommand?: string;
}

/** POSIX shell single-quote one argument. */
function shellQuote(arg: string): string {
  return /^[\w./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'"'"'`)}'`;
}

export function rewriteInlineAcceptCommand(
  accept: string,
  files: readonly string[],
  options: InlineAcceptRewriteOptions = {}
): string | null {
  const cmd = accept.trim();
  // A one-liner the command policy already runs unattended (an import/assert
  // smoke check) is kept as the Planner wrote it.
  try {
    const argv = tokenizeSimpleCommand(cmd).map((w) => removeQuotes(w));
    if (
      argv.length > 0 &&
      classifyCommand(argv, {
        worktreeRoot: options.worktreeRoot,
        cwd: options.worktreeRoot,
      }).classification === "allowed"
    ) {
      return null;
    }
  } catch {
    // Unparseable: fall through to the rewrite.
  }
  if (INLINE_PYTHON_ACCEPT.test(cmd)) {
    const testFiles = files.filter(
      (f) => PYTHON_TEST_FILE.test(f) || /(?:^|\/)tests?\/[^/]+\.py$/i.test(f)
    ).filter((f) => !/(?:^|\/)__init__\.py$/.test(f));
    // Keep the project's own runner: a pytest-style suite run under unittest
    // collects nothing and exits 5.
    const usesPytest =
      /\bpytest\b/.test(options.recordedTestCommand ?? "") || /\bpytest\b/.test(cmd);
    const runner = usesPytest ? "python3 -m pytest" : "python3 -m unittest";
    return testFiles.length > 0
      ? `${runner} -v ${testFiles.map(shellQuote).join(" ")}`
      : runner;
  }
  if (INLINE_NODE_ACCEPT.test(cmd)) {
    return "npm test";
  }
  return null;
}

/** Applies {@link rewriteInlineAcceptCommand} to every task and re-renders the Pact. */
export function normalizeInlineAcceptCommands(
  parsed: {
    markdown: string;
    tasks: PactTask[];
  },
  options: InlineAcceptRewriteOptions = {}
): { markdown: string; tasks: PactTask[] } {
  let changed = false;
  const tasks = parsed.tasks.map((t) => {
    const current = String(t.acceptanceCommand ?? t.accept ?? "");
    const next = rewriteInlineAcceptCommand(current, t.files ?? t.filesInScope ?? [], options);
    if (next === null) return t;
    changed = true;
    return { ...t, acceptanceCommand: next, accept: next };
  });
  const hasSupersedes = tasks.some(
    (t) => typeof t.supersedes === "string" && t.supersedes.trim().length > 0
  );
  return changed
    ? { markdown: renderPact(tasks, { includeSupersedes: hasSupersedes }), tasks }
    : parsed;
}

async function executePlannerWorkflow(
  options: PactPlannerOptions,
  isRevision: boolean
): Promise<PactDraftResult> {
  // 1. Model verification via supervisor if provided (fail-closed)
  const supervisorCheck = verifyPlannerSupervisor(options.supervisor);
  if (!supervisorCheck.ok) {
    throw new PactPlannerModelError(
      `Model verification failed for Planner session: ${supervisorCheck.error}`
    );
  }

  // 2. Build prompt grounded in deathCertificate, repoPath/worktreeDir, signals, feedback.
  // Re-plan mode supplies a fully formed revision prompt built from the real failure evidence.
  const parseOptions = {
    allowSupersedes: options.allowSupersedes === true,
    existingTaskIds: options.coverageTasks?.map((t) => t.id),
    allowedExternalDependencyIds: options.allowedExternalDependencyIds,
    replaceableTasks: options.replaceableTaskIds
      ? (options.coverageTasks ?? []).filter((t) =>
          (options.replaceableTaskIds as readonly string[]).includes(t.id)
        )
      : undefined,
  };
  const computeCoverageTasks = (addedTasks: readonly PactTask[]): PactTask[] =>
    options.coverageTasks
      ? [...options.coverageTasks, ...addedTasks]
      : [...addedTasks];
  const prompt = isRevision
    ? (options.revisionPrompt ?? buildPlannerRevisionPrompt(options))
    : buildPlannerPrompt(options);

  // 3. Execute runner or synthesize
  let parsedPact: { markdown: string; tasks: PactTask[] };

  if (typeof options.plannerRunner === "function") {
    try {
      const raw = await options.plannerRunner(prompt, {
        deathCertificate: options.deathCertificate,
        repoPath: options.worktreeDir ?? options.repoPath,
        signals: options.signals,
        feedback: options.feedback ?? options.revisionNotes,
        isRevision,
      });
      parsedPact = extractAndParsePact(raw, parseOptions);
    } catch (err) {
      if (err instanceof PactPlannerError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new PactPlannerError(`Planner runner failed: ${msg}`, "PLANNER_RUNNER_FAILED", err);
    }
  } else if (
    options.sessionClient &&
    typeof options.sessionClient.prompt === "function"
  ) {
    try {
      const raw = await options.sessionClient.prompt(prompt);
      try {
        parsedPact = extractAndParsePact(raw, parseOptions);
      } catch (parseErr) {
        if (!(parseErr instanceof PactPlannerGrammarError)) {
          throw parseErr;
        }
        const grammarRetryRaw = await options.sessionClient.prompt(
          buildGrammarRetryPrompt(parseErr.message, {
            isRevision,
            allowSupersedes: options.allowSupersedes === true,
            existingTaskIds: parseOptions.existingTaskIds,
            allowedExternalDependencyIds: parseOptions.allowedExternalDependencyIds,
          })
        );
        parsedPact = extractAndParsePact(grammarRetryRaw, parseOptions);
      }

      // One retry: tell the live session what is uncovered. The fail-closed
      // coverage check in step 4 still decides the final outcome.
      const firstCoverage = verifyDeathCertificateCoverage(
        computeCoverageTasks(parsedPact.tasks),
        options.deathCertificate
      );
      if (!firstCoverage.ok) {
        const retryRaw = await options.sessionClient.prompt(
          buildCoverageRetryPrompt(firstCoverage.uncoveredFailures)
        );
        parsedPact = extractAndParsePact(retryRaw, parseOptions);
      }
    } catch (err) {
      if (err instanceof PactPlannerError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new PactPlannerError(
        `Session client prompt failed: ${msg}`,
        "SESSION_CLIENT_FAILED",
        err
      );
    }
  } else if (typeof options.synthesizer === "function") {
    try {
      const raw = await options.synthesizer(prompt, {
        deathCertificate: options.deathCertificate,
        repoPath: options.worktreeDir ?? options.repoPath,
        signals: options.signals,
        feedback: options.feedback ?? options.revisionNotes,
        isRevision,
      });
      parsedPact = extractAndParsePact(raw, parseOptions);
    } catch (err) {
      if (err instanceof PactPlannerError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new PactPlannerError(`Synthesizer failed: ${msg}`, "SYNTHESIZER_FAILED", err);
    }
  } else {
    parsedPact = synthesizeDefaultPact(options);
  }

  // 3b. Inline interpreter one-liners (`python3 -c`, `node -e`) are never on the
  // sandbox allowlist, so every run of such an `- accept:` stops for a human
  // approval. Rewrite them to the allowlisted test runner for the task's scope.
  const recordedTest = (options.deathCertificate as any)?.test?.command;
  parsedPact = normalizeInlineAcceptCommands(parsedPact, {
    worktreeRoot: options.worktreeDir ?? options.repoPath,
    recordedTestCommand: typeof recordedTest === "string" ? recordedTest : undefined,
  });

  // 4. Verify DeathCertificate failure coverage via PactService.verifyDeathCertificateCoverage (fail-closed).
  // Re-plan mode verifies coverage over the union of the already-merged tasks and the added tasks.
  const coverageResult = verifyDeathCertificateCoverage(
    computeCoverageTasks(parsedPact.tasks),
    options.deathCertificate
  );
  if (!coverageResult.ok) {
    const uncov = coverageResult.uncoveredFailures
      .map((f) => f.ruleId ?? f.file ?? f.description ?? "unknown")
      .join(", ");
    throw new PactPlannerCoverageError(
      `Pact tasks do not cover all DeathCertificate failures: uncovered [${uncov}]`,
      coverageResult
    );
  }

  // 5. Version, hashes and IDs
  const sha256 = crypto
    .createHash("sha256")
    .update(parsedPact.markdown)
    .digest("hex");

  let version: number;
  if (typeof options.pactVersion === "number") {
    version = options.pactVersion;
  } else if (isRevision) {
    version = (options.previousVersion ?? 1) + 1;
  } else {
    version = 1;
  }

  const draftId =
    options.draftId ??
    `pact-${options.runId}-${isRevision ? `v${version}-` : ""}${sha256.slice(0, 12)}`;

  // 6. Append event (pact.drafted or pact.revised)
  const defaultEventKind = isRevision ? "pact.revised" : "pact.drafted";
  const eventKind = options.eventKind ?? defaultEventKind;

  const event: EventInput = {
    runId: options.runId,
    kind: eventKind,
    actor: "planner",
    ts: Date.now(),
    data: {
      pactVersion: version,
      tasks: parsedPact.tasks,
      markdown: parsedPact.markdown,
      sha256,
      draftId,
      coverage: coverageResult,
      feedback: isRevision ? (options.feedback ?? options.revisionNotes ?? "") : undefined,
      refs: [`pact:${sha256}`],
    },
  };

  await emitPlannerEvent(options, event);

  // 7. Write to file if path requested or available
  let filePath: string | undefined;
  const root = options.worktreeDir ?? options.repoPath;
  const targetPath =
    options.pactPath ?? (root ? path.join(root, "spec", "tasks.md") : undefined);

  if (targetPath && options.writePact !== false) {
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, parsedPact.markdown, "utf-8");
      filePath = targetPath;
    } catch (err) {
      if (options.pactPath) {
        throw err;
      }
    }
  }

  return {
    ok: true,
    draftId,
    sha256,
    markdown: parsedPact.markdown,
    tasks: parsedPact.tasks,
    version,
    coverage: coverageResult,
    filePath,
    modelVerified: true,
  };
}

/**
 * Stage 2: Generates the initial draft of the Pact with Planner Skeleton.
 */
export async function generatePactWithPlanner(
  options: PactPlannerOptions
): Promise<PactDraftResult> {
  return executePlannerWorkflow(options, false);
}

/**
 * Stage 2: Revises an existing Pact with Planner Skeleton based on user feedback.
 */
export async function revisePactWithPlanner(
  options: PactPlannerOptions
): Promise<PactDraftResult> {
  return executePlannerWorkflow(options, true);
}

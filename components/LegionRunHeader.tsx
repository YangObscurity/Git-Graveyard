"use client";

import React, { useEffect, useState } from "react";
import {
  activeRunningCommand,
  elapsedSeconds as runElapsedSeconds,
  mergedTaskCount,
  needsUserCount,
  openAsks,
  pendingApprovals,
  type RunView,
} from "@/lib/ui/run-model";
import { useRunStream } from "@/lib/ui/use-run-stream";
import { StatusPill } from "./ui/StatusPill";

export interface LegionRunHeaderProps {
  runId: string;
  phase: string;
  repoTarget?: string;
  isReconnecting?: boolean;
  isOffline?: boolean;
  tasksMerged?: number;
  tasksTotal?: number;
  latestToolCall?: {
    tool: string;
    skeletonId?: string;
    args?: unknown;
  } | null;
  activeCommand?: {
    command: string;
    skeletonId?: string;
    step?: string;
  } | null;
  pendingActionsCount?: number;
  pendingActionDescription?: string | null;
  elapsedSeconds?: number;
  toolCallsUsed?: number;
  /** Recorded ceiling; omit when the run has none recorded. */
  toolCallsCap?: number | null;
  wallClockMinutes?: number;
  /** Recorded ceiling; omit when the run has none recorded. */
  wallClockCapMinutes?: number | null;
  creditsUsed?: number | null;
  creditsCap?: number | null;
  /** Recorded budget percent from `budget.update.percent` (M24). */
  budgetPercent?: number | null;
  /** Recorded budget percentages keyed by dimension from `budget.update` events. */
  budgetPercents?: Record<string, number> | null;
  /** When true, follow `/api/runs/[runId]/events` directly (used on Pact and Reliquary pages). */
  followRun?: boolean;
}

const PHASES: readonly string[] = [
  "queued",
  "exhume",
  "plan",
  "pact_review",
  "legion",
  "final_check",
  "report",
  "done",
] as const;

function formatClock(seconds: number): string {
  const safeSec = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

function getBurnBarColor(ratio: number): string {
  if (ratio > 0.9) {
    return "bg-rose-500 shadow-[0_0_10px_rgba(244,63,94,0.45)]";
  }
  if (ratio >= 0.75) {
    return "bg-amber-400 shadow-[0_0_10px_rgba(245,158,11,0.35)]";
  }
  return "bg-emerald-400 shadow-[0_0_10px_rgba(16,185,129,0.35)]";
}

function getPhaseTone(
  phaseLower: string
): "emerald" | "amber" | "crimson" | "violet" | "neutral" {
  if (phaseLower === "done") return "emerald";
  if (phaseLower === "queued" || phaseLower === "pact_review") return "amber";
  if (phaseLower === "final_check" || phaseLower === "report") return "violet";
  if (phaseLower === "legion" || phaseLower === "exhume" || phaseLower === "plan") {
    return "emerald";
  }
  return "neutral";
}

function capNumber(
  caps: Record<string, unknown> | null,
  key: string
): number | null {
  const value = caps?.[key];
  return typeof value === "number" && value > 0 ? value : null;
}

function resolveDimensionPercent(
  percents: Record<string, number> | null | undefined,
  keys: readonly string[]
): number | null {
  if (!percents) return null;
  for (const key of keys) {
    const val = percents[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return Math.max(0, Math.min(100, val));
    }
  }
  return null;
}

function describePendingAction(view: RunView): string | null {
  const pending = pendingApprovals(view);
  if (pending.length > 0) {
    return `Approval required: ${pending[0].command}`;
  }
  const asks = openAsks(view);
  if (asks.length > 0) {
    return `Question waiting: ${asks[0].question}`;
  }
  return null;
}

function LegionRunHeaderView({
  runId,
  phase,
  repoTarget,
  isReconnecting = false,
  isOffline = false,
  tasksMerged,
  tasksTotal,
  latestToolCall,
  activeCommand,
  pendingActionsCount = 0,
  pendingActionDescription,
  elapsedSeconds = 0,
  toolCallsUsed = 0,
  toolCallsCap = null,
  wallClockMinutes = 0,
  wallClockCapMinutes = null,
  creditsUsed = null,
  creditsCap = null,
  budgetPercent = null,
  budgetPercents = null,
}: LegionRunHeaderProps) {
  const phaseLower = (phase || "queued").toLowerCase();
  const currentPhaseIndex = PHASES.indexOf(phaseLower);

  const headerUiState: "connected" | "reconnecting" | "offline" | "completed" =
    phaseLower === "done"
      ? "completed"
      : isOffline
      ? "offline"
      : isReconnecting
      ? "reconnecting"
      : "connected";

  // Format "Now" sentence from unfinished command.started or latest skeleton.tool_call (Requirement 37.1)
  let nowSentence = "Now: Waiting for next tool call";
  if (phaseLower === "done") {
    nowSentence = "Now: Nothing is running";
  } else if (activeCommand) {
    const skelPrefix = activeCommand.skeletonId ? `${activeCommand.skeletonId}: ` : "";
    nowSentence = `Now: ${skelPrefix}running ${activeCommand.command}`;
  } else if (latestToolCall) {
    const skelPrefix = latestToolCall.skeletonId ? `${latestToolCall.skeletonId}: ` : "";
    nowSentence = `Now: ${skelPrefix}running ${latestToolCall.tool}`;
  }

  // Explain "not reported" once, below the meters, when any value is missing.
  const creditsNotReported = creditsUsed === null || creditsUsed === undefined;
  const hasUnreportedValue = !toolCallsCap || !wallClockCapMinutes || creditsNotReported;

  // Credits display: "credits or not reported" (Requirement 37.10)
  const creditsText =
    creditsUsed !== null && creditsUsed !== undefined
      ? `${creditsUsed}${creditsCap ? ` / ${creditsCap}` : ""} credits`
      : "not reported";

  // Budget meter percentages come strictly from recorded `budget.update.percent` events (M24).
  const toolCallsPercent = resolveDimensionPercent(budgetPercents, [
    "toolCallsPerRun",
    "toolCalls",
    "tool_calls",
  ]);
  const wallClockPercent = resolveDimensionPercent(budgetPercents, [
    "runWallClockMs",
    "wallClock",
    "wall_clock",
    "wallClockMinutes",
  ]);
  const creditsPercent = resolveDimensionPercent(budgetPercents, [
    "creditsPerRun",
    "credits",
  ]);
  const overallBudgetPercent =
    typeof budgetPercent === "number" && Number.isFinite(budgetPercent)
      ? Math.max(0, Math.min(100, budgetPercent))
      : null;

  const hasTaskProgress = typeof tasksTotal === "number" && tasksTotal > 0;
  const totalSegments = hasTaskProgress ? Math.min(tasksTotal!, 12) : PHASES.length;
  const completedSegments = hasTaskProgress
    ? Math.round(((tasksMerged ?? 0) / tasksTotal!) * totalSegments)
    : Math.max(0, currentPhaseIndex + 1);

  return (
    <header
      data-ui-element="legion-header"
      data-ui-state={headerUiState}
      className="crypt-panel-engraved p-4 md:p-5 space-y-4 font-mono text-bone"
    >
      {/* Top Banner: Run ID, Repo Target, Phase Pill, SSE Live Indicator & Leave Notice */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between border-b border-white/[0.08] pb-3 gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs uppercase tracking-wider bg-recessed text-ash px-2 py-0.5 rounded border border-[var(--border-engraved)]">
            Run
          </span>
          <span className="text-sm font-bold text-bone tracking-tight">{runId}</span>
          {repoTarget && (
            <span className="text-xs text-parchment bg-recessed border border-white/[0.08] px-2 py-0.5 rounded truncate max-w-[220px]">
              {repoTarget}
            </span>
          )}
          <StatusPill
            tone={getPhaseTone(phaseLower)}
            pulse={phaseLower !== "done"}
            label={phase.replace("_", " ")}
            uiState={phaseLower}
          />
          {/* SSE Live Stream Indicator */}
          <span
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-xs uppercase tracking-wider ${
              headerUiState === "reconnecting"
                ? "border-[var(--arcane-amber-border)] bg-amber-950/40 text-amber-300"
                : headerUiState === "offline"
                ? "border-[var(--crimson-seal-border)] bg-rose-950/40 text-rose-300"
                : "border-[var(--necromancy-emerald-border)] bg-emerald-950/35 text-emerald-300"
            }`}
          >
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full ${
                headerUiState === "reconnecting"
                  ? "bg-amber-400 crypt-pulse-emerald"
                  : headerUiState === "offline"
                  ? "bg-rose-400"
                  : headerUiState === "completed"
                  ? "bg-emerald-400"
                  : "bg-emerald-400 crypt-pulse-emerald"
              }`}
            />
            {headerUiState === "reconnecting"
              ? "RECONNECTING"
              : headerUiState === "offline"
              ? "OFFLINE"
              : headerUiState === "completed"
              ? "STREAM CLOSED"
              : "CONNECTED"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-4 justify-between lg:justify-end">
          {/* Segmented Progress Bar */}
          <div className="flex items-center gap-2 text-xs">
            <span className="text-dust uppercase tracking-wider">
              {hasTaskProgress
                ? `Tasks ${tasksMerged ?? 0}/${tasksTotal}`
                : `Stage ${Math.max(1, currentPhaseIndex + 1)}/${PHASES.length}`}
            </span>
            <div className="flex items-center gap-0.5" aria-hidden="true">
              {Array.from({ length: totalSegments }).map((_, idx) => {
                const filled = idx < completedSegments;
                return (
                  <span
                    key={idx}
                    className={`h-2 w-2.5 rounded-[2px] border ${
                      filled
                        ? "bg-emerald-400/85 border-emerald-300/60"
                        : "bg-recessed border-white/10"
                    }`}
                  />
                );
              })}
            </div>
          </div>

          <div className="text-xs text-ash">
            {phaseLower === "done"
              ? "This run has ended. Its record stays readable here."
              : "You can leave this page. The run keeps going."}
          </div>
        </div>
      </div>

      {/* Stage Ribbon (Requirement 37.1) */}
      <nav aria-label="Run Phase Progression">
        <ol className="grid grid-cols-4 md:grid-cols-8 gap-1.5 text-center text-xs">
          {PHASES.map((p, idx) => {
            const isActive = p.toLowerCase() === phaseLower;
            const isPast = currentPhaseIndex !== -1 && idx < currentPhaseIndex;

            let stageClass =
              "border-white/[0.06] bg-recessed text-dust";
            if (isActive) {
              stageClass =
                "border-[var(--necromancy-emerald-border)] bg-emerald-950/50 text-emerald-300 font-bold shadow-[0_0_16px_-6px_rgba(16,185,129,0.55)]";
            } else if (isPast) {
              stageClass =
                "border-[var(--border-engraved)] bg-slab text-parchment";
            }

            return (
              <li
                key={p}
                className={`py-1.5 px-1 rounded border uppercase text-xs truncate transition-colors ${stageClass}`}
                title={`Phase: ${p}`}
              >
                {p.replace("_", " ")}
              </li>
            );
          })}
        </ol>
      </nav>

      {/* "Now" sentence and "You" slot (Requirement 37.1, 37.4) */}
      <div className="crypt-well grid grid-cols-1 md:grid-cols-2 gap-3 text-xs p-3">
        <div className="flex items-center space-x-2 min-w-0">
          <span className="text-dust font-semibold shrink-0">[Now]</span>
          <span className="text-amber-300 truncate" title={nowSentence}>
            {nowSentence}
          </span>
        </div>

        <div className="flex items-center space-x-2 min-w-0">
          <span className="text-dust font-semibold shrink-0">[You]</span>
          {pendingActionsCount > 0 ? (
            <div className="flex items-center space-x-2 truncate">
              <span className="px-1.5 py-0.5 rounded bg-amber-950/80 text-amber-200 border border-[var(--arcane-amber-border)] font-bold shrink-0">
                [!] {pendingActionsCount} action{pendingActionsCount === 1 ? "" : "s"}
              </span>
              <span className="text-bone truncate">
                {pendingActionDescription || "Action required"}
              </span>
            </div>
          ) : (
            <span className="text-ash">No actions needed right now</span>
          )}
        </div>
      </div>

      {/* Clocks & Budget Burn Meters (Requirement 37.1, M24) */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
        <div className="crypt-well p-2.5">
          <span className="text-dust text-xs uppercase tracking-wider block">
            Run Clock
          </span>
          <span className="text-bone text-sm font-bold tabular-nums mt-0.5 block">
            {formatClock(elapsedSeconds)}
          </span>
        </div>

        <div className="crypt-well p-2.5 space-y-1.5" data-testid="legion-budget-meter">
          <div className="flex items-center justify-between gap-2">
            <span className="text-dust text-xs uppercase tracking-wider">
              Budget Meter
            </span>
            <span className="text-bone tabular-nums font-medium">
              {overallBudgetPercent !== null
                ? `${Math.round(overallBudgetPercent)}%`
                : "Not reported"}
            </span>
          </div>
          {overallBudgetPercent !== null ? (
            <div className="h-1.5 w-full rounded-full bg-neutral-900 overflow-hidden border border-white/[0.06]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${getBurnBarColor(
                  overallBudgetPercent / 100
                )}`}
                style={{ width: `${Math.round(overallBudgetPercent)}%` }}
              />
            </div>
          ) : (
            <div className="h-1.5 w-full rounded-full bg-neutral-900/60 border border-white/[0.04]" />
          )}
        </div>

        <div className="crypt-well p-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-dust text-xs uppercase tracking-wider">
              Tool Calls Meter
            </span>
            <span className="text-bone tabular-nums font-medium">
              {toolCallsUsed}
              {toolCallsCap ? ` / ${toolCallsCap}` : " (cap not reported)"}
            </span>
          </div>
          {toolCallsPercent !== null ? (
            <div className="h-1.5 w-full rounded-full bg-neutral-900 overflow-hidden border border-white/[0.06]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${getBurnBarColor(
                  toolCallsPercent / 100
                )}`}
                style={{ width: `${Math.round(toolCallsPercent)}%` }}
              />
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="h-1.5 flex-1 rounded-full bg-neutral-900/60 border border-white/[0.04]" />
              <span className="text-xs text-dust shrink-0">Not reported</span>
            </div>
          )}
        </div>

        <div className="crypt-well p-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-dust text-xs uppercase tracking-wider">
              Wall Clock Meter
            </span>
            <span className="text-bone tabular-nums font-medium">
              {wallClockMinutes}m
              {wallClockCapMinutes ? ` / ${wallClockCapMinutes}m` : " (cap not reported)"}
            </span>
          </div>
          {wallClockPercent !== null ? (
            <div className="h-1.5 w-full rounded-full bg-neutral-900 overflow-hidden border border-white/[0.06]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${getBurnBarColor(
                  wallClockPercent / 100
                )}`}
                style={{ width: `${Math.round(wallClockPercent)}%` }}
              />
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="h-1.5 flex-1 rounded-full bg-neutral-900/60 border border-white/[0.04]" />
              <span className="text-xs text-dust shrink-0">Not reported</span>
            </div>
          )}
        </div>

        <div className="crypt-well p-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-dust text-xs uppercase tracking-wider">
              Credits Meter
            </span>
            <span className="text-bone tabular-nums font-medium">{creditsText}</span>
          </div>
          {creditsPercent !== null ? (
            <div className="h-1.5 w-full rounded-full bg-neutral-900 overflow-hidden border border-white/[0.06]">
              <div
                className={`h-full rounded-full transition-all duration-300 ${getBurnBarColor(
                  creditsPercent / 100
                )}`}
                style={{ width: `${Math.round(creditsPercent)}%` }}
              />
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <div className="h-1.5 flex-1 rounded-full bg-neutral-900/60 border border-white/[0.04]" />
              <span className="text-xs text-dust shrink-0">Not reported</span>
            </div>
          )}
        </div>
      </div>

      {hasUnreportedValue && (
        <p className="text-xs text-dust" data-testid="legion-not-reported-note">
          A value shows as not reported when the run did not record it.
          {creditsNotReported ? " Credits are not reported by the CLI." : ""}
        </p>
      )}
    </header>
  );
}

function LiveLegionRunHeader(props: LegionRunHeaderProps) {
  const { view, reconnecting } = useRunStream(props.runId, { live: true });
  const [now, setNow] = useState<number>(() => Date.now());

  const effectivePhase =
    view.phase !== "unknown" ? view.phase : props.phase || "queued";
  const isDone = effectivePhase.toLowerCase() === "done";

  useEffect(() => {
    if (isDone) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isDone]);

  const elapsed =
    view.startedAt !== null
      ? runElapsedSeconds(view, now)
      : props.elapsedSeconds ?? 0;
  const runningCmd = activeRunningCommand(view);
  const tasksTotal =
    props.tasksTotal ?? (view.tasks.length > 0 ? view.tasks.length : undefined);

  return (
    <LegionRunHeaderView
      {...props}
      phase={effectivePhase}
      isReconnecting={props.isReconnecting || reconnecting}
      latestToolCall={props.latestToolCall ?? view.latestToolCall}
      activeCommand={
        props.activeCommand ??
        (runningCmd
          ? {
              command: runningCmd.command,
              skeletonId: runningCmd.skeletonId,
              step: runningCmd.step,
            }
          : null)
      }
      pendingActionsCount={
        view.lastSeq > 0 ? needsUserCount(view) : props.pendingActionsCount
      }
      pendingActionDescription={
        props.pendingActionDescription ?? describePendingAction(view)
      }
      elapsedSeconds={elapsed}
      tasksTotal={tasksTotal}
      tasksMerged={
        props.tasksMerged ?? (tasksTotal ? mergedTaskCount(view) : undefined)
      }
      toolCallsUsed={view.lastSeq > 0 ? view.toolCalls : props.toolCallsUsed}
      toolCallsCap={
        props.toolCallsCap ?? capNumber(view.caps, "maxToolCalls")
      }
      wallClockMinutes={Math.floor(elapsed / 60)}
      wallClockCapMinutes={
        props.wallClockCapMinutes ?? capNumber(view.caps, "maxMinutes")
      }
      creditsCap={props.creditsCap ?? capNumber(view.caps, "maxCredits")}
      budgetPercent={
        props.budgetPercent !== undefined
          ? props.budgetPercent
          : view.latestBudgetPercent?.percent ?? null
      }
      budgetPercents={
        props.budgetPercents ??
        (Object.keys(view.budgetPercents).length > 0
          ? view.budgetPercents
          : null)
      }
    />
  );
}

export function LegionRunHeader(props: LegionRunHeaderProps) {
  if (props.followRun) {
    return <LiveLegionRunHeader {...props} />;
  }
  return <LegionRunHeaderView {...props} />;
}

export default LegionRunHeader;

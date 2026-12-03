"use client";

import React, { useEffect, useRef, useState } from "react";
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
import { isReducedMotionPreferred } from "@/components/ReplayPlayer";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { GlossedTerm } from "@/components/GlossedTerm";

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
  /**
   * Whether the current route actually renders the `#needs-you-slot` anchor.
   * When false (e.g. the shared Pact / Reliquary header) the Needs-you chip
   * renders as a non-interactive status badge instead of a dead click button.
   * Defaults to `!followRun`.
   */
  canScrollToNeedsYou?: boolean;
  /** Optional collapsible timeline control rendered next to the task/stage counter. */
  timelineToggle?: { open: boolean; onToggle: () => void; label?: string };
  /** Optional timeline body rendered below the header when `timelineToggle.open`. */
  timelineSlot?: React.ReactNode;
  /** Optional ref forwarded to the sticky `<header>` for dynamic height measurement. */
  headerRef?: React.Ref<HTMLElement>;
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

/** Clamps a recorded percentage (0-100) into a GPU scaleX(0..1) factor. */
export function budgetScaleX(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(1, percent / 100));
}

/** Returns true when pending actions increased into or within a positive count. */
export function shouldIgnitePendingActions(
  prevCount: number,
  nextCount: number
): boolean {
  return nextCount > prevCount && nextCount > 0;
}

/** Smoothly scrolls to `#needs-you-slot`, honoring reduced-motion preference. */
export function scrollToNeedsYouSlot(reducedMotion?: boolean): boolean {
  if (typeof document === "undefined") return false;
  const target = document.getElementById("needs-you-slot");
  if (!target) return false;
  const preferAuto = reducedMotion ?? isReducedMotionPreferred();
  target.scrollIntoView({
    behavior: preferAuto ? "auto" : "smooth",
    block: "start",
  });
  if (typeof target.focus === "function") {
    target.focus({ preventScroll: true });
  }
  return true;
}

function getBurnBarFillClass(ratio: number): string {
  if (ratio > 0.9) {
    return "crypt-meter__fill crypt-meter__fill--fail shadow-[var(--glow-crimson)]";
  }
  if (ratio >= 0.75) {
    return "crypt-meter__fill crypt-meter__fill--wait shadow-[var(--glow-amber)]";
  }
  return "crypt-meter__fill";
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
  followRun = false,
  canScrollToNeedsYou,
  timelineToggle,
  timelineSlot,
  headerRef,
}: LegionRunHeaderProps) {
  const phaseLower = (phase || "queued").toLowerCase();
  const currentPhaseIndex = PHASES.indexOf(phaseLower);
  // A follow-only header (Pact / Reliquary) has no `#needs-you-slot` to scroll
  // to, so it defaults to a non-interactive badge rather than a dead button.
  const canScrollNeedsYou = canScrollToNeedsYou ?? !followRun;

  const prevPendingCountRef = useRef(pendingActionsCount);
  const [igniteCounter, setIgniteCounter] = useState(0);
  const [isIgniting, setIsIgniting] = useState(false);

  useEffect(() => {
    const prevCount = prevPendingCountRef.current;
    prevPendingCountRef.current = pendingActionsCount;
    // When nothing needs the user, the flame can never stay ignited.
    if (pendingActionsCount === 0) {
      setIsIgniting(false);
      return;
    }
    if (shouldIgnitePendingActions(prevCount, pendingActionsCount)) {
      setIgniteCounter((c) => c + 1);
    }
  }, [pendingActionsCount]);

  // The 600ms flame flash is driven only by a genuine ignition counter bump, so
  // a later drop in pendingActionsCount never clears (and thus strands) the timer.
  useEffect(() => {
    if (igniteCounter === 0) return;
    setIsIgniting(true);
    const timer = setTimeout(() => setIsIgniting(false), 600);
    return () => clearTimeout(timer);
  }, [igniteCounter]);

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

  // Explain the quiet usage line once, below the meters, when any value is missing.
  const creditsNotReported = creditsUsed === null || creditsUsed === undefined;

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

  // The quiet usage line shows whenever any dimension has no recorded value, so
  // the meters never render as a grid of "Not reported" (item 4).
  const overallBudgetPercent =
    typeof budgetPercent === "number" && Number.isFinite(budgetPercent)
      ? Math.max(0, Math.min(100, budgetPercent))
      : null;

  const hasToolCallsUsage =
    typeof toolCallsUsed === "number" && toolCallsUsed > 0;
  const showToolCallsMeter =
    Boolean(toolCallsCap) || toolCallsPercent !== null || hasToolCallsUsage;

  const hasWallClockUsage =
    typeof wallClockMinutes === "number" && wallClockMinutes > 0;
  const showWallClockMeter =
    Boolean(wallClockCapMinutes) ||
    wallClockPercent !== null ||
    hasWallClockUsage;

  const hasCreditsUsage = creditsUsed !== null && creditsUsed !== undefined;
  const showCreditsMeter = hasCreditsUsage || creditsPercent !== null;

  const hasAnyTrackedMeter =
    overallBudgetPercent !== null ||
    showToolCallsMeter ||
    showWallClockMeter ||
    showCreditsMeter;

  const hasUnreportedValue =
    overallBudgetPercent === null ||
    toolCallsPercent === null ||
    wallClockPercent === null ||
    creditsPercent === null ||
    !toolCallsCap ||
    !wallClockCapMinutes ||
    creditsNotReported;

  const hasTaskProgress = typeof tasksTotal === "number" && tasksTotal > 0;
  const displayStageNum =
    currentPhaseIndex === -1 ? 1 : currentPhaseIndex + 1;

  return (
    <header
      ref={headerRef}
      data-ui-element="legion-header"
      data-ui-state={headerUiState}
      className="crypt-panel-engraved rounded-2xl px-4 py-2 sm:px-5 sm:py-2.5 space-y-1.5 text-[var(--fg-bone)] md:sticky md:top-16 z-30"
    >
      {/* Row 1: Run ID, Repo Target, Status Chips, 8-Stage Segmented Strip & Timeline Toggle */}
      <div className="min-h-[32px] flex flex-wrap lg:flex-nowrap items-center justify-between border-b border-[var(--border-hairline)] pb-1.5 gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {followRun ? (
            <div className="flex items-center gap-2 min-w-0 leading-none">
              <span className="text-xs uppercase tracking-wider bg-[var(--bg-recessed)] text-[var(--fg-ash)] px-2 py-0.5 rounded-md border border-[var(--border-engraved)] shrink-0">
                Run
              </span>
              <span
                className="font-mono text-sm font-bold text-[var(--fg-bone)] tracking-tight truncate max-w-[190px]"
                title={runId}
              >
                {runId}
              </span>
            </div>
          ) : (
            <h1 className="text-sm sm:text-base font-bold text-[var(--fg-bone)] tracking-tight flex items-center gap-2 min-w-0 leading-none">
              <span className="shrink-0"><GlossedTerm term="Legion" /></span>
              <span
                className="font-mono text-xs font-semibold text-[var(--fg-parchment)] bg-[var(--bg-recessed)] border border-[var(--border-engraved)] px-2 py-0.5 rounded-md truncate max-w-[190px]"
                title={runId}
              >
                {runId}
              </span>
            </h1>
          )}
          {repoTarget && (
            <span
              className="font-mono text-xs text-[var(--fg-parchment)] bg-[var(--bg-recessed)] border border-[var(--border-hairline)] px-2 py-0.5 rounded-md truncate max-w-[180px]"
              title={repoTarget}
            >
              {repoTarget}
            </span>
          )}
          <StatusPill
            tone={getPhaseTone(phaseLower)}
            pulse={phaseLower !== "done"}
            label={phase.replace("_", " ")}
            icon={
              <StateGlyph
                family={
                  getPhaseTone(phaseLower) === "emerald"
                    ? "risen"
                    : getPhaseTone(phaseLower) === "amber"
                    ? "wait"
                    : getPhaseTone(phaseLower) === "violet"
                    ? "kiro"
                    : "idle"
                }
                variant={
                  phaseLower === "done"
                    ? "check"
                    : phaseLower === "queued" || phaseLower === "pact_review"
                    ? "hourglass"
                    : phaseLower === "final_check" || phaseLower === "report"
                    ? "spec"
                    : "play"
                }
              />
            }
            uiState={phaseLower}
          />
          {/* SSE Live Stream Indicator */}
          <span
            className={`crypt-tag ${
              headerUiState === "reconnecting"
                ? "crypt-tag--wait"
                : headerUiState === "offline"
                ? "crypt-tag--fail"
                : "crypt-tag--risen"
            } uppercase tracking-wider`}
          >
            <StateGlyph
              family={
                headerUiState === "reconnecting"
                  ? "wait"
                  : headerUiState === "offline"
                  ? "fail"
                  : "risen"
              }
              variant={
                headerUiState === "reconnecting"
                  ? "hourglass"
                  : headerUiState === "offline"
                  ? "cross"
                  : headerUiState === "completed"
                  ? "check"
                  : "dot"
              }
            />
            <span>
              {headerUiState === "reconnecting"
                ? "RECONNECTING"
                : headerUiState === "offline"
                ? "OFFLINE"
                : headerUiState === "completed"
                ? "STREAM CLOSED"
                : "CONNECTED"}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0 justify-between lg:justify-end">
          {hasTaskProgress && (
            <span className="font-mono text-xs text-[var(--fg-ash)] tabular-nums whitespace-nowrap">
              Tasks {tasksMerged ?? 0}/{tasksTotal}
            </span>
          )}

          {/* 8-Stage Sub-State Segmented Strip */}
          <nav
            aria-label="Run Phase Progression"
            className="flex items-center gap-1.5"
          >
            <span className="font-mono text-xs text-[var(--fg-ash)] tabular-nums whitespace-nowrap">
              Stage {displayStageNum}/{PHASES.length}
            </span>
            <ol
              data-testid="legion-stage-segments"
              className="flex items-center gap-1 list-none m-0 p-0"
            >
              {PHASES.map((p, idx) => {
                const isActive = p.toLowerCase() === phaseLower;
                const isPast =
                  currentPhaseIndex !== -1 && idx < currentPhaseIndex;

                let segClass =
                  "bg-[var(--bg-recessed)] border-[var(--border-hairline)] w-3";
                if (isActive) {
                  segClass =
                    phaseLower === "done"
                      ? "bg-[var(--state-risen)] border-[var(--state-risen-border)] w-5"
                      : "bg-[var(--kiro-purple)] border-[var(--spectral-violet-border)] w-5";
                } else if (isPast) {
                  segClass =
                    "bg-[var(--fg-parchment)]/60 border-[var(--border-engraved)] w-3";
                }

                return (
                  <li
                    key={p}
                    aria-current={isActive ? "step" : undefined}
                    title={`Phase: ${p.replace("_", " ")}`}
                    className={`h-2 rounded-full border transition-colors ${segClass}`}
                  >
                    <span className="sr-only">{p.replace("_", " ")}</span>
                  </li>
                );
              })}
            </ol>
          </nav>

          {timelineToggle ? (
            <button
              type="button"
              data-testid="legion-header-timeline-toggle"
              aria-expanded={timelineToggle.open}
              onClick={timelineToggle.onToggle}
              className="crypt-btn-ghost crypt-btn-sm rounded-lg text-xs"
            >
              {timelineToggle.label ?? "Timeline"}
            </button>
          ) : null}
        </div>
      </div>

      {/* Row 2: [Now] + [You] + Inline Clock & Budget Chips */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-2 text-xs">
        <div className="crypt-well rounded-lg px-2.5 py-1.5 flex items-center gap-2 min-w-0 min-h-[34px] lg:h-[34px] lg:flex-1">
          <StateGlyph
            family={phaseLower === "done" ? "idle" : "risen"}
            variant={phaseLower === "done" ? "dash" : "play"}
          />
          <span className="font-mono text-xs font-bold text-[var(--fg-ash)] shrink-0">
            [Now]
          </span>
          <span
            className="font-mono text-xs text-[var(--fg-bone)] truncate"
            title={nowSentence}
          >
            {nowSentence}
          </span>
        </div>

        <div
          data-needs={pendingActionsCount > 0 ? "true" : "false"}
          data-igniting={isIgniting ? "true" : "false"}
          className={`rounded-lg px-2.5 py-1.5 flex items-center gap-2 min-w-0 min-h-[34px] lg:h-[34px] lg:flex-1 border transition-[border-color,box-shadow,background-color] duration-200 ${
            pendingActionsCount > 0
              ? "border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] shadow-[var(--glow-amber)]"
              : "border-[var(--border-engraved)] bg-[var(--bg-recessed)]/70"
          } ${isIgniting ? "is-igniting" : ""}`.trim()}
        >
          <span
            className={`crypt-candle inline-flex shrink-0 ${
              isIgniting ? "is-igniting" : ""
            }`.trim()}
          >
            <span className="flame inline-flex">
              <StateGlyph
                family={pendingActionsCount > 0 ? "wait" : "idle"}
                variant={pendingActionsCount > 0 ? "flame" : "dash"}
              />
            </span>
          </span>
          <span className="font-mono text-xs font-bold text-[var(--fg-ash)] shrink-0">
            [You]
          </span>
          {pendingActionsCount > 0 ? (
            canScrollNeedsYou ? (
              <button
                type="button"
                data-testid="legion-header-needs-you-btn"
                onClick={() => scrollToNeedsYouSlot()}
                title="Jump to Needs you"
                className="flex items-center gap-1.5 min-w-0 text-left cursor-pointer rounded-lg hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
              >
                <span
                  key={`pending-badge-${igniteCounter}`}
                  className={`${
                    igniteCounter > 0 ? "crypt-enter " : ""
                  }crypt-tag crypt-tag--wait font-bold shrink-0`.trim()}
                >
                  [!] {pendingActionsCount} action{pendingActionsCount === 1 ? "" : "s"}
                </span>
                <span className="text-xs font-medium text-[var(--fg-bone)] truncate">
                  {pendingActionDescription || "Action required"}
                </span>
              </button>
            ) : (
              // Routes without a `#needs-you-slot` (Pact / Reliquary) show a
              // non-interactive status badge, never a dead click button.
              <span
                role="status"
                data-testid="legion-header-needs-you-status"
                className="flex items-center gap-1.5 min-w-0"
              >
                <span className="crypt-tag crypt-tag--wait font-bold shrink-0">
                  [!] {pendingActionsCount} action{pendingActionsCount === 1 ? "" : "s"}
                </span>
                <span className="text-xs font-medium text-[var(--fg-bone)] truncate">
                  {pendingActionDescription || "Action required"}
                </span>
              </span>
            )
          ) : (
            <span className="text-xs text-[var(--fg-ash)] truncate">
              No actions needed right now
            </span>
          )}
        </div>

        {/* Inline Clocks & Budget Chips — rendered only when the run recorded
            a value; otherwise omitted and explained by the quiet note below. */}
        <div
          data-testid="legion-header-meters"
          className="flex flex-wrap lg:flex-nowrap items-center gap-1.5 shrink-0 text-xs"
        >
          <div className="crypt-well rounded-lg px-2.5 py-1 min-h-[34px] lg:h-[34px] flex items-center gap-1.5 whitespace-nowrap">
            <span className="text-[var(--fg-ash)] text-xs">Run Clock</span>
            <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
              {formatClock(elapsedSeconds)}
            </span>
          </div>

          {overallBudgetPercent !== null ? (
            <div
              className="crypt-well rounded-lg px-2.5 py-1 min-h-[34px] lg:h-[34px] flex items-center gap-1.5 whitespace-nowrap"
              data-testid="legion-budget-meter"
            >
              <span className="text-[var(--fg-ash)] text-xs">Budget</span>
              <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                {Math.round(overallBudgetPercent)}%
              </span>
              <div className="crypt-meter__bar relative w-10">
                <div
                  className={getBurnBarFillClass(overallBudgetPercent / 100)}
                  style={{ transform: `scaleX(${budgetScaleX(overallBudgetPercent)})` }}
                />
                <span
                  aria-hidden="true"
                  className="hidden"
                  style={{ width: `${Math.round(overallBudgetPercent)}%` }}
                />
              </div>
            </div>
          ) : null}

          {showToolCallsMeter ? (
            <div className="crypt-well rounded-lg px-2.5 py-1 min-h-[34px] lg:h-[34px] flex items-center gap-1.5 whitespace-nowrap">
              <span className="text-[var(--fg-ash)] text-xs">Tool Calls</span>
              {toolCallsCap ? (
                <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                  {toolCallsUsed} / {toolCallsCap}
                </span>
              ) : hasToolCallsUsage ? (
                <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                  {toolCallsUsed}
                </span>
              ) : null}
              {toolCallsPercent !== null ? (
                <div className="crypt-meter__bar relative w-10">
                  <div
                    className={getBurnBarFillClass(toolCallsPercent / 100)}
                    style={{ transform: `scaleX(${budgetScaleX(toolCallsPercent)})` }}
                  />
                  <span
                    aria-hidden="true"
                    className="hidden"
                    style={{ width: `${Math.round(toolCallsPercent)}%` }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {showWallClockMeter ? (
            <div className="crypt-well rounded-lg px-2.5 py-1 min-h-[34px] lg:h-[34px] flex items-center gap-1.5 whitespace-nowrap">
              <span className="text-[var(--fg-ash)] text-xs">Wall Clock</span>
              {wallClockCapMinutes ? (
                <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                  {wallClockMinutes}m / {wallClockCapMinutes}m
                </span>
              ) : hasWallClockUsage ? (
                <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                  {wallClockMinutes}m
                </span>
              ) : null}
              {wallClockPercent !== null ? (
                <div className="crypt-meter__bar relative w-10">
                  <div
                    className={getBurnBarFillClass(wallClockPercent / 100)}
                    style={{ transform: `scaleX(${budgetScaleX(wallClockPercent)})` }}
                  />
                  <span
                    aria-hidden="true"
                    className="hidden"
                    style={{ width: `${Math.round(wallClockPercent)}%` }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {showCreditsMeter ? (
            <div className="crypt-well rounded-lg px-2.5 py-1 min-h-[34px] lg:h-[34px] flex items-center gap-1.5 whitespace-nowrap">
              <span className="text-[var(--fg-ash)] text-xs">Credits</span>
              {hasCreditsUsage ? (
                <span className="font-mono text-[var(--fg-bone)] text-xs font-bold tabular-nums">
                  {creditsUsed}
                  {creditsCap ? ` / ${creditsCap}` : ""}
                </span>
              ) : null}
              {creditsPercent !== null ? (
                <div className="crypt-meter__bar relative w-10">
                  <div
                    className={getBurnBarFillClass(creditsPercent / 100)}
                    style={{ transform: `scaleX(${budgetScaleX(creditsPercent)})` }}
                  />
                  <span
                    aria-hidden="true"
                    className="hidden"
                    style={{ width: `${Math.round(creditsPercent)}%` }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {/* Quiet 1-line status + usage footer (always present to keep height fixed) */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-[var(--fg-ash)] min-h-[16px] leading-4">
        <span>
          {phaseLower === "done"
            ? "This run has ended. Its record stays readable here."
            : "You can leave this page. The run keeps going."}
        </span>
        {hasUnreportedValue ? (
          <span data-testid="legion-not-reported-note">
            {hasAnyTrackedMeter
              ? "Some budget caps or percentages were not reported for this run."
              : "Usage and cost were not tracked for this run."}
            {creditsNotReported ? " Credits are not reported by the CLI." : ""}
          </span>
        ) : null}
      </div>

      {timelineToggle?.open && timelineSlot ? (
        <div
          data-testid="legion-header-timeline-slot"
          className="pt-2 border-t border-[var(--border-hairline)]"
        >
          {timelineSlot}
        </div>
      ) : null}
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

"use client";

import React, { useEffect, useRef, useState } from "react";
import { Mascot, MASCOT_ROLES, type MascotRole, type MascotState } from "./ui/Mascot";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { CommandRow, type CommandRowItem } from "./CommandRow";
import { LayToRestModal } from "./LayToRestModal";
import { recoveryOutcomeLabel, skeletonElapsedSeconds } from "@/lib/ui/run-model";
import { announcePolite } from "@/components/a11y/AriaAnnouncer";

/**
 * Extracts optional Grimoire rule ID (M1-M6) and file reference from a console
 * log line so each DOM log row carries `data-rule` and `data-file` attributes.
 */
export function parseLogLineMeta(line: string): { rule: string; file: string } {
  const ruleMatch =
    line.match(/\b(?:rule|grimoire)[:=\s]+(M[1-6]|[A-Za-z0-9_.-]+)\b/i) ??
    line.match(/\b(M[1-6])\b/);
  const fileMatch =
    line.match(/\bfile[:=\s]+([^\s,;)'"]+)/i) ??
    line.match(/(?:^|[\s([`'"@])([A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::\d+)?(?:[\s)\]`'",;]|$)/);
  return {
    rule: ruleMatch?.[1] ?? "",
    file: fileMatch?.[1] ?? "",
  };
}

export interface SkeletonData {
  skeletonId: string;
  role: string;
  state: string;
  taskIds: string[];
  attempt: number;
  sessionId?: string | null;
  modelId?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  currentToolCall: {
    tool: string;
    toolCallId?: string;
    startedAt: number;
    args?: unknown;
  } | null;
  toolCallsCount: number;
  /** True once a tool call was recorded; a missing count is not a fake zero. */
  toolCallsRecorded?: boolean;
  logs: string[];
  elapsedSeconds: number;
  credits: number | null;
  worktree: string;
  candidateSha256?: string | null;
  verdict?: string | null;
  commands?: CommandRowItem[];
  lastEvent: {
    seq?: number;
    kind?: string;
    ts?: number;
    actor?: string;
    data?: unknown;
  } | null;
  silentSeconds?: number;
  isSilent?: boolean;
  recoveryOutcome?: "resumed" | "restarted" | null;
}

export interface LegionSkeletonCardProps {
  skeleton: SkeletonData;
  runDone?: boolean;
  /** Run-level flag: the Necromancer is recovering after a restart. */
  recovering?: boolean;
  /** True only when this Skeleton was raised after the initial snapshot in live streaming. */
  isNewlyRaised?: boolean;
  /** True when this Skeleton owns the currently selected task in TaskGraph/TaskTable. */
  isSelectedTask?: boolean;
  /** Optional override for the laid-to-rest transition animation state. */
  isResting?: boolean;
  onSendInstruction?: (skeletonId: string, instruction?: string) => void;
  onInterrupt?: (skeletonId: string) => void;
  onReraise?: (skeletonId: string) => void;
  onLayToRest?: (skeletonId: string, choice: "keep" | "discard") => void;
  onAddReviewFocus?: (skeletonId: string, focus?: string) => void;
}

/** Resolves the motion lifecycle classes for a Skeleton card. */
export function resolveSkeletonMotionClasses(opts: {
  isNewlyRaised: boolean;
  isLaidToRest: boolean;
  isResting: boolean;
  isCompleted: boolean;
  isClosing: boolean;
}): string {
  const classes: string[] = [];
  if (opts.isNewlyRaised && !opts.isLaidToRest && !opts.isCompleted) {
    classes.push("is-raising");
  }
  if (opts.isCompleted) {
    classes.push("is-complete");
    if (opts.isClosing) classes.push("is-closing");
  }
  if (opts.isLaidToRest) {
    if (opts.isResting) classes.push("is-resting");
    classes.push("is-rested");
  }
  return classes.join(" ");
}

type CanonicalSkeletonUiState =
  | "queued"
  | "working"
  | "auditing"
  | "awaiting_approval"
  | "merged"
  | "failed"
  | "rejected";

function formatClock(seconds: number): string {
  const safeSec = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

/** A Skeleton that has reported nothing for this long is shown as idle. */
const SILENT_IDLE_SECONDS = 120;
/** Amber is reserved for a real stall: this long with no recorded event. */
const SILENT_STALL_SECONDS = 600;

function resolveMascotRole(role: string): MascotRole {
  const normalized = role.trim().toLowerCase().replace(/_/g, "-");
  if ((MASCOT_ROLES as readonly string[]).includes(normalized)) {
    return normalized as MascotRole;
  }
  return "bonesetter";
}

function resolveMascotState(
  state: string,
  isRecovering: boolean
): MascotState {
  if (state === "completed" || state === "done" || state === "merged") {
    return "done";
  }
  if (
    state === "failed" ||
    state === "error" ||
    state === "rejected" ||
    state === "laid_to_rest" ||
    state === "abandoned" ||
    state === "stopped"
  ) {
    return "failed";
  }
  if (
    isRecovering ||
    state === "running" ||
    state === "starting" ||
    state === "working" ||
    state === "auditing"
  ) {
    return "working";
  }
  return "idle";
}

function resolveUiState(state: string): CanonicalSkeletonUiState {
  if (state === "auditing") return "auditing";
  if (state === "awaiting_approval" || state === "blocked") return "awaiting_approval";
  if (state === "merged" || state === "completed" || state === "done") return "merged";
  if (state === "rejected") return "rejected";
  if (
    state === "failed" ||
    state === "error" ||
    state === "laid_to_rest" ||
    state === "abandoned" ||
    state === "stopped"
  ) {
    return "failed";
  }
  if (state === "queued") return "queued";
  return "working";
}

/**
 * The message shown when an interrupt confirmation can no longer be trusted
 * because the command it was opened for has already finished.
 */
export const INTERRUPT_STALE_MESSAGE =
  "The command finished before the interrupt was sent.";

export interface InterruptConfirmBinding {
  /** Tool call id captured when the confirmation opened, or null if none. */
  toolCallId: string | null;
}

/**
 * Decides whether an open interrupt confirmation still refers to the command
 * the operator meant to stop. It is stale when the run has ended, the Skeleton
 * has no running tool call, or the current tool call id differs from the one
 * captured when the confirmation opened.
 */
export function interruptConfirmStillValid(
  binding: InterruptConfirmBinding | null,
  currentToolCallId: string | null | undefined,
  runDone: boolean
): boolean {
  if (runDone) return false;
  if (binding === null) return false;
  if (currentToolCallId === null || currentToolCallId === undefined) return false;
  return binding.toolCallId === currentToolCallId;
}

/** Minimal document surface for resolving the interrupt confirmation root. */
export interface InterruptConfirmLookup {
  getElementById(id: string): Element | null;
  querySelector(selector: string): Element | null;
}

/**
 * Resolves the interrupt confirmation root for a Skeleton. The confirmation
 * carries `id=skeleton-interrupt-confirm-<skeletonId>`, so the focus-reclaim
 * check can see focus inside it. Falls back to the collapse wrapper (whose id
 * is stable even while the confirmation unmounts) and then to a data-testid
 * query, so a confirmation without the id can still be tracked.
 */
export function resolveInterruptConfirmRoot(
  doc: InterruptConfirmLookup | null,
  skeletonId: string
): Element | null {
  if (!doc) return null;
  return (
    doc.getElementById(`skeleton-interrupt-confirm-${skeletonId}`) ??
    doc.getElementById(`skeleton-interrupt-collapse-${skeletonId}`) ??
    doc.querySelector(
      `[data-testid="skeleton-interrupt-confirm-${skeletonId}"]`
    ) ??
    null
  );
}

export function LegionSkeletonCard({
  skeleton,
  runDone = false,
  recovering = false,
  isNewlyRaised = false,
  isSelectedTask = false,
  isResting = false,
  onSendInstruction,
  onInterrupt,
  onReraise,
  onLayToRest,
  onAddReviewFocus,
}: LegionSkeletonCardProps) {
  const [showLayToRestConfirm, setShowLayToRestConfirm] = useState(false);
  const [showInterruptConfirm, setShowInterruptConfirm] = useState(false);
  // The tool call id captured when the interrupt confirmation was opened, so a
  // confirmation can never be applied to a different command than the one shown.
  const [interruptConfirmBinding, setInterruptConfirmBinding] =
    useState<InterruptConfirmBinding | null>(null);
  // The user writes the instruction or review focus; nothing is sent without text.
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [logOpen, setLogOpen] = useState(true);
  // E02: the card is a compact row by default; the full detail is disclosed on
  // demand. Only a Skeleton waiting on the Owner opens by default.
  const initiallyWaitingOnOwner =
    (skeleton.state || "").toLowerCase() === "awaiting_approval" ||
    (skeleton.state || "").toLowerCase() === "blocked";
  const [detailOpen, setDetailOpen] = useState(initiallyWaitingOnOwner);
  const [focusedDisabledReason, setFocusedDisabledReason] = useState<string | null>(null);
  const [announceLogs, setAnnounceLogs] = useState(false);
  const [staleInterruptNotice, setStaleInterruptNotice] = useState<string | null>(null);
  const interruptBtnRef = useRef<HTMLButtonElement>(null);
  const composerBtnRef = useRef<HTMLButtonElement>(null);

  // After an async interrupt confirmation closes, return focus to the Interrupt
  // button when it is usable, otherwise to the card title (a tabIndex={-1}
  // landmark) so focus never silently drops to document.body.
  function reclaimFocusFromInterrupt(titleId: string) {
    const btn = interruptBtnRef.current;
    if (btn && !btn.disabled) {
      btn.focus();
      return;
    }
    const title =
      typeof document !== "undefined" ? document.getElementById(titleId) : null;
    if (title && typeof title.focus === "function") title.focus();
  }

  // Move focus into the composer or interrupt confirmation when opened via keyboard/click.
  useEffect(() => {
    if (!composerOpen || showLayToRestConfirm || typeof document === "undefined") return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`skeleton-composer-input-${skeleton.skeletonId}`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [composerOpen, showLayToRestConfirm, skeleton.skeletonId]);

  useEffect(() => {
    if (!showInterruptConfirm || showLayToRestConfirm || typeof document === "undefined") return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`skeleton-interrupt-cancel-${skeleton.skeletonId}`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [showInterruptConfirm, showLayToRestConfirm, skeleton.skeletonId]);

  const role = skeleton.role || "unknown";
  const isWarden = role.toLowerCase() === "warden";
  const state = (skeleton.state || "unknown").toLowerCase();

  const isRunning = state === "running" || state === "starting" || state === "working";
  const isAuditing = state === "auditing";
  const isAwaitingApproval = state === "awaiting_approval" || state === "blocked";
  const isLaidToRest = state === "laid_to_rest" || state === "abandoned";
  const isCompleted = state === "completed" || state === "done" || state === "merged";
  const isRejected = state === "rejected";
  const isFailed = state === "failed" || state === "error";
  const isStopped = state === "stopped";

  const prevLaidToRestRef = useRef(isLaidToRest);
  const [isRestingTransition, setIsRestingTransition] = useState(false);
  useEffect(() => {
    const wasLaidToRest = prevLaidToRestRef.current;
    prevLaidToRestRef.current = isLaidToRest;
    if (!wasLaidToRest && isLaidToRest) {
      setIsRestingTransition(true);
      const timer = setTimeout(() => setIsRestingTransition(false), 650);
      return () => clearTimeout(timer);
    }
  }, [isLaidToRest]);

  const prevCompletedRef = useRef(isCompleted);
  const [isClosingTransition, setIsClosingTransition] = useState(false);
  useEffect(() => {
    const wasCompleted = prevCompletedRef.current;
    prevCompletedRef.current = isCompleted;
    if (!wasCompleted && isCompleted) {
      setIsClosingTransition(true);
      const timer = setTimeout(() => setIsClosingTransition(false), 650);
      return () => clearTimeout(timer);
    }
  }, [isCompleted]);
  // Recovering covers both an explicit "recovering" state and a run-level
  // restart recovery while this Skeleton is still active.
  const isRecovering =
    state === "recovering" ||
    (recovering &&
      !isCompleted &&
      !isFailed &&
      !isRejected &&
      !isStopped &&
      !isLaidToRest);
  const recoveryLabel = recoveryOutcomeLabel(skeleton.recoveryOutcome);

  const uiState = resolveUiState(state);

  // E02: auto-open the detail when this Skeleton starts waiting on the Owner.
  useEffect(() => {
    if (isAwaitingApproval) setDetailOpen(true);
  }, [isAwaitingApproval]);

  // E09: silence reads as a neutral "idle"; amber is reserved for a real stall,
  // and a concluded Skeleton is never "silent" (nothing is left to wait for).
  const silentSeconds = skeleton.silentSeconds ?? 0;
  const isSilent = skeleton.isSilent || silentSeconds >= SILENT_IDLE_SECONDS;
  const isSettled =
    isCompleted || isFailed || isRejected || isStopped || isLaidToRest;
  const showIdleBadge = isSilent && !isSettled && !runDone;
  const isStalled = showIdleBadge && silentSeconds >= SILENT_STALL_SECONDS;
  const idleMinutes = Math.max(1, Math.round(silentSeconds / 60));
  const idleLabel = `idle ${idleMinutes}m`;
  const stallLabel = `Silent for ${formatClock(silentSeconds)}`;

  // State text, icon, and card aura
  let stateIcon = "[IDLE]";
  let stateTone: "emerald" | "amber" | "crimson" | "violet" | "neutral" = "neutral";
  let cardAuraClass = "border-[var(--border-hairline)] border-t-[var(--border-control)]";

  if (isRecovering) {
    stateIcon = "[RECV]";
    stateTone = "violet";
    cardAuraClass = "border-[var(--spectral-violet-border)] border-t-[var(--spectral-violet)]";
  } else if (isRunning || isAuditing) {
    stateIcon = isAuditing ? "[AUDIT]" : "[RUN]";
    stateTone = "emerald";
    cardAuraClass =
      "border-[var(--spectral-violet-border)] border-t-[var(--kiro-purple)] shadow-[var(--shadow-slab),0_0_24px_-8px_rgba(144,70,255,0.45)]";
  } else if (isAwaitingApproval || state === "queued") {
    stateIcon = isAwaitingApproval ? "[WAIT]" : "[QUEUE]";
    stateTone = "amber";
    cardAuraClass =
      "border-[var(--arcane-amber-border)] border-t-[var(--arcane-amber)] shadow-[var(--shadow-slab),var(--glow-amber)]";
  } else if (isFailed || isRejected) {
    stateIcon = isRejected ? "[REJ]" : "[FAIL]";
    stateTone = "crimson";
    cardAuraClass =
      "border-[var(--crimson-seal-border)] border-t-[var(--crimson-seal)] shadow-[var(--shadow-slab),var(--glow-crimson)]";
  } else if (isCompleted) {
    stateIcon = "[DONE]";
    stateTone = "emerald";
    cardAuraClass =
      "border-[var(--state-risen-border)] border-t-[var(--state-risen)]";
  } else if (isLaidToRest) {
    stateIcon = "[REST]";
    stateTone = "crimson";
    cardAuraClass = "border-[var(--crimson-seal-border)] border-t-[var(--crimson-seal)]";
  } else if (isStopped) {
    stateIcon = "[STOP]";
    stateTone = "neutral";
    cardAuraClass = "border-[var(--border-engraved)] border-t-[var(--fg-ash)]";
  }

  const mascotRole = resolveMascotRole(role);
  const mascotState = resolveMascotState(state, isRecovering);

  // Current tool call running time — compute only after mount to avoid SSR hydration clock drift.
  const activeToolStartedAt = skeleton.currentToolCall?.startedAt ?? null;
  const [clientNowMs, setClientNowMs] = useState<number | null>(null);
  useEffect(() => {
    if (activeToolStartedAt === null) {
      setClientNowMs(null);
      return;
    }
    setClientNowMs(Date.now());
    const timer = setInterval(() => {
      setClientNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [activeToolStartedAt]);

  // Close the interrupt confirmation automatically when it no longer refers to
  // the command the operator meant to stop: the run ended, the Skeleton has no
  // running tool call, or the tool call id changed since the confirmation opened.
  useEffect(() => {
    if (!showInterruptConfirm) return;
    const currentToolCallId = skeleton.currentToolCall?.toolCallId ?? null;
    if (!interruptConfirmStillValid(interruptConfirmBinding, currentToolCallId, runDone)) {
      const titleId = `skeleton-card-title-${skeleton.skeletonId}`;
      const doc = typeof document !== "undefined" ? document : null;
      const active = doc ? (doc.activeElement as HTMLElement | null) : null;
      const confirmEl = resolveInterruptConfirmRoot(doc, skeleton.skeletonId);
      const focusInsideConfirm = Boolean(
        confirmEl &&
          typeof confirmEl.contains === "function" &&
          active &&
          confirmEl.contains(active)
      );
      // Only reclaim focus if it is still inside the confirmation (or on its
      // trigger): a user who moved focus elsewhere keeps it where they put it.
      const shouldReclaim =
        focusInsideConfirm ||
        active === interruptBtnRef.current ||
        active === null ||
        active === doc?.body;
      setShowInterruptConfirm(false);
      setInterruptConfirmBinding(null);
      setStaleInterruptNotice(INTERRUPT_STALE_MESSAGE);
      announcePolite(INTERRUPT_STALE_MESSAGE);
      if (shouldReclaim) {
        reclaimFocusFromInterrupt(titleId);
      }
    }
  }, [showInterruptConfirm, interruptConfirmBinding, skeleton.currentToolCall, runDone]);

  const toolRunningSeconds =
    activeToolStartedAt !== null && clientNowMs !== null
      ? Math.max(0, Math.floor((clientNowMs - activeToolStartedAt) / 1000))
      : 0;

  // Credits text: "credits or not reported" (Requirement 37.10)
  const creditsText =
    skeleton.credits !== null && skeleton.credits !== undefined
      ? `${skeleton.credits} credits`
      : "not reported";

  // Disabled reasons for buttons (Requirement 37.12)
  const sendInstructionDisabled = runDone || (!isRunning && !isAuditing) || isRecovering;
  const sendInstructionDisabledReason = sendInstructionDisabled
    ? runDone
      ? "Run has concluded"
      : isRecovering
      ? "Worker is recovering after restart"
      : "Skeleton is not actively running"
    : "";

  const interruptDisabled = runDone || !skeleton.currentToolCall || (!isRunning && !isAuditing);
  const interruptDisabledReason = interruptDisabled
    ? runDone
      ? "Run has concluded"
      : !isRunning && !isAuditing
      ? "Skeleton is not running"
      : "No active tool call to interrupt"
    : "";

  const reraiseDisabled =
    runDone || isCompleted || isStopped || ((isRunning || isAuditing) && !isFailed);
  const reraiseDisabledReason = reraiseDisabled
    ? runDone
      ? "Run has concluded"
      : isCompleted
      ? "Skeleton has already finished"
      : isStopped
      ? "Skeleton has stopped"
      : "Skeleton is already running"
    : "";

  const layToRestDisabled = runDone || isLaidToRest || isCompleted || isStopped;
  const layToRestDisabledReason = layToRestDisabled
    ? runDone
      ? "Run has concluded"
      : isCompleted
      ? "Skeleton has already finished"
      : isStopped
      ? "Skeleton has stopped"
      : "Skeleton has already been laid to rest"
    : "";

  const shortSha = skeleton.candidateSha256
    ? skeleton.candidateSha256.slice(0, 12)
    : null;

  const roleLower = role.toLowerCase();
  const isBuilder = roleLower === "bonesetter" || roleLower === "soul-stitcher";
  // The Planner never produces a candidate and is never reviewed by the Warden,
  // so both fields are omitted for it rather than shown as "pending".
  const isPlanner = roleLower === "planner";
  const showWardenVerdict = !isPlanner && !isWarden;
  const showCandidateSha = !isPlanner;
  const creditsRecorded = skeleton.credits !== null && skeleton.credits !== undefined;
  const toolCallsRecorded =
    skeleton.toolCallsRecorded === true || skeleton.toolCallsCount > 0;

  const verdictLabel =
    skeleton.verdict ||
    (isCompleted && isBuilder
      ? "approved"
      : isRejected
      ? "rejected"
      : isFailed
      ? "failed"
      : isStopped || runDone || !isBuilder
      ? "not reported"
      : "awaiting review");

  const verdictTone: "emerald" | "amber" | "crimson" | "neutral" =
    verdictLabel === "approve" || verdictLabel === "approved" || verdictLabel === "pass"
      ? "emerald"
      : verdictLabel === "reject" || verdictLabel === "rejected" || verdictLabel === "failed"
      ? "crimson"
      : verdictLabel === "awaiting review"
      ? "amber"
      : "neutral";

  const verdictIcon =
    verdictTone === "emerald"
      ? "✓"
      : verdictTone === "crimson"
      ? "✕"
      : verdictTone === "amber"
      ? "…"
      : "—";

  const cardTitleId = `skeleton-card-title-${skeleton.skeletonId}`;
  const detailCollapseId = `skeleton-detail-collapse-${skeleton.skeletonId}`;
  const logCollapseId = `skeleton-log-collapse-${skeleton.skeletonId}`;
  const interruptCollapseId = `skeleton-interrupt-collapse-${skeleton.skeletonId}`;
  const composerCollapseId = `skeleton-composer-collapse-${skeleton.skeletonId}`;
  const allLogs = skeleton.logs ?? [];
  const logStartIndex = Math.max(0, allLogs.length - 50);
  const tailLogs = allLogs.slice(logStartIndex);
  const displayedElapsedSeconds =
    skeleton.elapsedSeconds > 0
      ? skeleton.elapsedSeconds
      : skeletonElapsedSeconds(skeleton);
  const sessionIdText = skeleton.sessionId || "Not reported";
  const modelIdText = skeleton.modelId || "Not reported";

  // Compact row summary (E02): task id, elapsed and the last recorded event live
  // on the collapsed row so the card is readable without expanding it.
  const compactTaskId =
    skeleton.taskIds && skeleton.taskIds.length > 0
      ? skeleton.taskIds.join(", ")
      : null;
  const compactLastEvent = skeleton.lastEvent
    ? `${skeleton.lastEvent.kind || "event"} #${skeleton.lastEvent.seq ?? 0}`
    : null;

  const showRaising =
    Boolean(isNewlyRaised) &&
    !isLaidToRest &&
    !isCompleted &&
    !isFailed &&
    !isRejected &&
    !isStopped;
  const motionClasses = resolveSkeletonMotionClasses({
    isNewlyRaised: showRaising,
    isLaidToRest,
    isResting: isResting || isRestingTransition,
    isCompleted,
    isClosing: isClosingTransition,
  });
  const isInterruptOpen = showInterruptConfirm && !showLayToRestConfirm;
  const isComposerOpen = composerOpen && !showLayToRestConfirm;

  return (
    <article
      data-ui-element="legion-skeleton-card"
      data-ui-state={uiState}
      data-skeleton-id={skeleton.skeletonId}
      data-state={state}
      data-selected-task={isSelectedTask ? "true" : "false"}
      aria-labelledby={cardTitleId}
      aria-label={`Skeleton ${role} ${skeleton.skeletonId}`}
      className={`crypt-panel crypt-skel rounded-2xl border-t-2 p-5 sm:p-6 space-y-4 text-[var(--fg-bone)] transition-[border-color,box-shadow] duration-200 ${cardAuraClass} ${
        isSelectedTask
          ? "ring-2 ring-[var(--spectral-violet)] ring-offset-2 ring-offset-[var(--bg-abyss)]"
          : ""
      } ${motionClasses}`.trim()}
    >
      {showRaising && <span aria-hidden="true" className="crypt-skel__rim" />}
      {/* Compact summary row (E02): collapsed card is one compact row; the full
          detail is disclosed below (auto-opened while waiting on the Owner). */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div
          id={cardTitleId}
          tabIndex={-1}
          className="flex items-center gap-3 min-w-0 flex-1 outline-none"
        >
          <Mascot role={mascotRole} state={mascotState} size={40} />
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="flex items-baseline gap-2 flex-wrap min-w-0">
              <h3 className="t-h4 text-base font-bold text-[var(--fg-bone)] capitalize">
                {role}
              </h3>
              {compactTaskId && (
                <span
                  className="font-mono text-xs text-[var(--fg-ash)] truncate"
                  title={compactTaskId}
                >
                  · {compactTaskId}
                </span>
              )}
            </div>
            <div className="flex items-center gap-x-3 gap-y-0.5 flex-wrap text-xs text-[var(--fg-ash)]">
              <span className="font-mono tabular-nums" title="Elapsed time">
                {formatClock(displayedElapsedSeconds)}
              </span>
              {compactLastEvent && (
                <span
                  className="font-mono truncate text-[var(--fg-parchment)]"
                  title={compactLastEvent}
                >
                  {compactLastEvent}
                </span>
              )}
              <span
                className="font-mono truncate text-[var(--fg-dust)]"
                title={skeleton.sessionId ?? skeleton.skeletonId}
              >
                {skeleton.skeletonId}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          {showIdleBadge && !isStalled && (
            <span
              data-testid={`skeleton-idle-${skeleton.skeletonId}`}
              title={`No events for ${formatClock(silentSeconds)}`}
              className="font-mono text-xs text-[var(--fg-ash)]"
            >
              {idleLabel}
            </span>
          )}
          {showIdleBadge && isStalled && (
            <StatusPill
              tone="amber"
              icon={<StateGlyph family="wait" variant="hourglass" />}
              label={stallLabel}
              uiState="silent"
            />
          )}
          <StatusPill
            tone={stateTone}
            pulse={isRunning || isAuditing || isRecovering}
            icon={
              <StateGlyph
                family={
                  stateTone === "emerald"
                    ? "risen"
                    : stateTone === "amber"
                    ? "wait"
                    : stateTone === "crimson"
                    ? "fail"
                    : stateTone === "violet"
                    ? "kiro"
                    : "idle"
                }
                variant={
                  isRunning
                    ? "play"
                    : isAuditing
                    ? "eye"
                    : isCompleted
                    ? "check"
                    : isAwaitingApproval
                    ? "hourglass"
                    : isLaidToRest
                    ? "coffin"
                    : isFailed || isRejected
                    ? "cross"
                    : isRecovering
                    ? "session"
                    : "dash"
                }
              />
            }
            label={`${stateIcon} ${skeleton.state || "unknown"}`}
            uiState={uiState}
          />
          {isRecovering && (
            <StatusPill
              tone="violet"
              pulse
              icon={<StateGlyph family="kiro" variant="session" />}
              label="Recovering"
              uiState="recovering"
            />
          )}
          {recoveryLabel && (
            <StatusPill
              tone="violet"
              icon={<StateGlyph family="kiro" variant="session" />}
              label={recoveryLabel}
              uiState="recovered"
            />
          )}
          <button
            type="button"
            data-testid={`skeleton-card-toggle-${skeleton.skeletonId}`}
            aria-expanded={detailOpen}
            aria-controls={detailCollapseId}
            onClick={() => setDetailOpen((prev) => !prev)}
            className="crypt-btn-ghost crypt-btn-sm inline-flex items-center gap-1.5"
          >
            <span aria-hidden="true" className="crypt-chevron inline-block">
              ▸
            </span>
            <span>{detailOpen ? "Hide details" : "Details"}</span>
          </button>
        </div>
      </div>

      {/* Full detail (E02): collapsed by default; hidden blocks are dropped. */}
      <div
        id={detailCollapseId}
        data-open={detailOpen ? "true" : "false"}
        aria-hidden={!detailOpen}
        inert={!detailOpen}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="space-y-4 pt-4">

      {/* kiro-cli session metadata chip (I-08) */}
      <div
        data-testid={`skeleton-session-chip-${skeleton.skeletonId}`}
        className="kiro-panel rounded-xl px-3.5 py-2.5 text-xs flex flex-wrap items-center gap-x-4 gap-y-1.5"
      >
        <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--fg-bone)] uppercase tracking-wider">
          <StateGlyph family="kiro" variant="session" />
          <span>kiro-cli session</span>
        </span>
        <span className="text-[var(--fg-parchment)]">
          <span className="text-[var(--fg-ash)]">Session: </span>
          <code
            data-testid={`skeleton-session-id-${skeleton.skeletonId}`}
            className={`font-mono ${
              skeleton.sessionId ? "text-[var(--fg-bone)]" : "text-[var(--fg-ash)]"
            }`}
          >
            {sessionIdText}
          </code>
        </span>
        <span className="text-[var(--fg-parchment)]">
          <span className="text-[var(--fg-ash)]">Model: </span>
          <code
            data-testid={`skeleton-model-id-${skeleton.skeletonId}`}
            className={`font-mono ${
              skeleton.modelId ? "text-[var(--fg-bone)]" : "text-[var(--fg-ash)]"
            }`}
          >
            {modelIdText}
          </code>
        </span>
      </div>

      {/* Meta Grid */}
      <div className="crypt-well rounded-xl grid grid-cols-2 md:grid-cols-4 gap-3.5 text-xs p-3.5">
        {skeleton.taskIds && skeleton.taskIds.length > 0 && (
          <div>
            <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
              Task IDs
            </span>
            <span className="font-mono text-[var(--fg-bone)] mt-1 block">
              {skeleton.taskIds.join(", ")}
            </span>
          </div>
        )}

        <div>
          <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
            Attempt
          </span>
          <span className="font-mono text-[var(--fg-bone)] mt-1 block tabular-nums">
            Attempt {skeleton.attempt || 1}
          </span>
        </div>

        <div>
          <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
            Elapsed Time
          </span>
          <span className="font-mono text-[var(--fg-bone)] mt-1 block tabular-nums">
            {formatClock(displayedElapsedSeconds)}
          </span>
        </div>

        <div>
          <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
            Worktree
          </span>
          <span className="font-mono text-[var(--fg-bone)] truncate block mt-1">
            {skeleton.worktree || "Not reported"}
          </span>
        </div>

        {toolCallsRecorded ? (
          <div>
            <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
              Tool Calls
            </span>
            <span className="font-mono text-[var(--fg-bone)] mt-1 block tabular-nums">
              {skeleton.toolCallsCount}
            </span>
          </div>
        ) : null}

        {creditsRecorded ? (
          <div>
            <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
              Credits
            </span>
            <span className="font-mono text-[var(--fg-bone)] mt-1 block">
              {creditsText}
            </span>
          </div>
        ) : null}

        <div className="col-span-2">
          <span className="text-[var(--fg-ash)] text-xs uppercase tracking-wider block">
            Last Event
          </span>
          <span className="font-mono text-[var(--fg-parchment)] truncate block mt-1">
            {skeleton.lastEvent
              ? `${skeleton.lastEvent.kind || "event"} (#${skeleton.lastEvent.seq ?? 0})`
              : "No events recorded yet"}
          </span>
        </div>
      </div>

      {/* Current Tool Call (only when there is one — no empty placeholder) */}
      {skeleton.currentToolCall && (
        <div className="space-y-1.5">
          <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
            Current Tool Call
          </span>
          <div className="crypt-well rounded-xl border-[var(--spectral-violet-border)] p-3 text-xs text-[var(--state-wait-fg)] flex items-center justify-between gap-2">
            <span className="font-mono font-semibold truncate">
              Tool: {skeleton.currentToolCall.tool}
            </span>
            <span className="font-mono text-[var(--fg-ash)] shrink-0 tabular-nums">
              Running for {formatClock(toolRunningSeconds)}
            </span>
          </div>
        </div>
      )}

      {/* Optional Command Rows */}
      {skeleton.commands && skeleton.commands.length > 0 && (
        <div className="space-y-2">
          <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
            Executed Commands
          </span>
          <div className="space-y-2">
            {skeleton.commands.map((cmd, idx) => (
              <CommandRow key={cmd.id || `${cmd.command}-${idx}`} row={cmd} />
            ))}
          </div>
        </div>
      )}

      {/* Log Tail / Terminal Stream */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
            Log Tail
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid={`skeleton-log-toggle-${skeleton.skeletonId}`}
              aria-expanded={logOpen}
              aria-controls={logCollapseId}
              onClick={() => setLogOpen((prev) => !prev)}
              className="crypt-btn-ghost crypt-btn-sm inline-flex items-center gap-1.5"
            >
              <span
                aria-hidden="true"
                className="crypt-chevron inline-block"
              >
                ▸
              </span>
              <span>{logOpen ? "Hide log" : "Show log"}</span>
            </button>
            <button
              type="button"
              data-testid={`skeleton-log-announce-toggle-${skeleton.skeletonId}`}
              aria-pressed={announceLogs}
              onClick={() => setAnnounceLogs((prev) => !prev)}
              className="crypt-btn-ghost crypt-btn-sm"
            >
              {announceLogs
                ? logOpen
                  ? "Log announcements: On"
                  : "Log announcements: Paused (collapsed)"
                : "Log announcements: Off"}
            </button>
          </div>
        </div>
        <div
          id={logCollapseId}
          data-open={logOpen ? "true" : "false"}
          aria-hidden={!logOpen}
          inert={!logOpen}
          className="crypt-collapse"
        >
          <div className="crypt-collapse__inner">
            <div className="pt-2">
              <div
                role="log"
                aria-live={announceLogs ? "polite" : "off"}
                aria-label={`Log tail for ${role} ${skeleton.skeletonId}`}
                data-testid={`skeleton-log-${skeleton.skeletonId}`}
                tabIndex={0}
                className="crypt-well rounded-xl font-mono text-xs p-3.5 overflow-x-auto overflow-y-auto text-[var(--fg-parchment)] max-h-64 leading-relaxed"
              >
                {tailLogs.length > 0 ? (
                  tailLogs.map((line, idx) => {
                    const absIdx = logStartIndex + idx;
                    const meta = parseLogLineMeta(line);
                    return (
                      <div
                        key={`log-${absIdx}`}
                        data-testid={`skeleton-log-row-${skeleton.skeletonId}-${absIdx}`}
                        data-rule={meta.rule}
                        data-file={meta.file}
                        className="whitespace-pre-wrap break-words py-0.5"
                      >
                        {line}
                      </div>
                    );
                  })
                ) : runDone ? (
                  <div className="text-[var(--fg-dust)]">No log lines recorded</div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Candidate SHA & Warden Verdict Strip. The Planner produces no
          candidate and is not reviewed, so neither field is shown for it. */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-1">
        {showCandidateSha ? (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--bg-recessed)] border border-[var(--border-hairline)] text-[var(--fg-ash)]">
              <span className="text-[var(--fg-dust)]">candidateSha256:</span>
              <code
                className={`font-mono ${
                  shortSha ? "text-[var(--state-risen-fg)]" : "text-[var(--fg-dust)]"
                }`}
                title={skeleton.candidateSha256 ?? undefined}
              >
                {shortSha ? shortSha : "pending"}
              </code>
            </span>
          </div>
        ) : null}
        {showWardenVerdict ? (
          <div className="flex items-center gap-2">
            <span className="text-[var(--fg-ash)] uppercase tracking-wider">Warden:</span>
            <StatusPill
              tone={verdictTone}
              icon={
                <StateGlyph
                  family={
                    verdictTone === "emerald"
                      ? "risen"
                      : verdictTone === "crimson"
                      ? "fail"
                      : verdictTone === "amber"
                      ? "wait"
                      : "idle"
                  }
                  variant={
                    verdictTone === "emerald"
                      ? "seal"
                      : verdictTone === "crimson"
                      ? "seal-broken"
                      : verdictTone === "amber"
                      ? "hourglass"
                      : "dash"
                  }
                />
              }
              label={verdictLabel}
            />
          </div>
        ) : null}
      </div>

      {/* Focus Reason for Disabled Buttons */}
      {focusedDisabledReason && (
        <div className="crypt-enter crypt-notice crypt-notice--wait rounded-xl text-xs text-[var(--state-wait-fg)]">
          <StateGlyph family="wait" variant="hourglass" />
          <span>Notice: {focusedDisabledReason}</span>
        </div>
      )}

      {/* Stale Interrupt Notice */}
      {staleInterruptNotice && (
        <div
          data-testid={`skeleton-interrupt-stale-${skeleton.skeletonId}`}
          className="crypt-enter crypt-notice crypt-notice--wait rounded-xl text-xs text-[var(--state-wait-fg)]"
        >
          <StateGlyph family="wait" variant="hourglass" />
          <span>Notice: {staleInterruptNotice}</span>
        </div>
      )}

      {/* Collapsible confirmation / composer panels + Action Buttons */}
      <div>
        <div
          id={interruptCollapseId}
          data-open={isInterruptOpen ? "true" : "false"}
          aria-hidden={!isInterruptOpen}
          inert={!isInterruptOpen}
          className="crypt-collapse"
        >
          <div className="crypt-collapse__inner">
            <div className="pb-3">
              <SkeletonInterruptConfirm
                skeletonId={skeleton.skeletonId}
                onConfirm={() => {
                  const currentToolCallId = skeleton.currentToolCall?.toolCallId ?? null;
                  if (!interruptConfirmStillValid(interruptConfirmBinding, currentToolCallId, runDone)) {
                    setShowInterruptConfirm(false);
                    setInterruptConfirmBinding(null);
                    setStaleInterruptNotice(INTERRUPT_STALE_MESSAGE);
                    announcePolite(INTERRUPT_STALE_MESSAGE);
                    interruptBtnRef.current?.focus();
                    return;
                  }
                  setShowInterruptConfirm(false);
                  setInterruptConfirmBinding(null);
                  onInterrupt?.(skeleton.skeletonId);
                  interruptBtnRef.current?.focus();
                }}
                onCancel={() => {
                  setShowInterruptConfirm(false);
                  setInterruptConfirmBinding(null);
                  interruptBtnRef.current?.focus();
                }}
              />
            </div>
          </div>
        </div>

        <div
          id={composerCollapseId}
          data-open={isComposerOpen ? "true" : "false"}
          aria-hidden={!isComposerOpen}
          inert={!isComposerOpen}
          className="crypt-collapse"
        >
          <div className="crypt-collapse__inner">
            <div className="pb-3">
              <form
                data-testid={`skeleton-composer-${skeleton.skeletonId}`}
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = composerText.trim();
                  if (!text) return;
                  if (isWarden) {
                    onAddReviewFocus?.(skeleton.skeletonId, text);
                  } else {
                    onSendInstruction?.(skeleton.skeletonId, text);
                  }
                  setComposerText("");
                  setComposerOpen(false);
                  composerBtnRef.current?.focus();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setComposerOpen(false);
                    setComposerText("");
                    composerBtnRef.current?.focus();
                  }
                }}
                className="crypt-well rounded-xl p-4 space-y-3"
              >
                <label
                  htmlFor={`skeleton-composer-input-${skeleton.skeletonId}`}
                  className="block text-xs uppercase tracking-wider text-[var(--fg-ash)]"
                >
                  {isWarden ? "Review focus for the Warden" : "Instruction for this Skeleton"}
                </label>
                <textarea
                  id={`skeleton-composer-input-${skeleton.skeletonId}`}
                  value={composerText}
                  onChange={(e) => setComposerText(e.target.value)}
                  rows={2}
                  placeholder={
                    isWarden
                      ? "What should the Warden look at?"
                      : "What should this Skeleton do next?"
                  }
                  className="crypt-input text-xs"
                />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="submit"
                    disabled={!composerText.trim()}
                    className="crypt-btn-primary crypt-btn-sm"
                  >
                    {isWarden ? "Add review focus" : "Send instruction"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setComposerOpen(false);
                      setComposerText("");
                      composerBtnRef.current?.focus();
                    }}
                    className="crypt-btn-ghost crypt-btn-sm"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>

        {/* Lay to Rest Confirmation (action bar stays mounted so focus restores cleanly) */}
        {showLayToRestConfirm && (
          <LayToRestModal
            skeletonId={skeleton.skeletonId}
            role={role}
            onKeep={() => {
              setShowLayToRestConfirm(false);
              onLayToRest?.(skeleton.skeletonId, "keep");
            }}
            onDiscard={() => {
              setShowLayToRestConfirm(false);
              onLayToRest?.(skeleton.skeletonId, "discard");
            }}
            onCancel={() => setShowLayToRestConfirm(false)}
          />
        )}

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-2 pt-3 border-t border-[var(--border-hairline)]">
          {isWarden ? (
            <button
              ref={composerBtnRef}
              type="button"
              aria-expanded={composerOpen}
              aria-controls={composerCollapseId}
              onClick={() => {
                setShowInterruptConfirm(false);
                setInterruptConfirmBinding(null);
                setComposerOpen((prev) => !prev);
              }}
              disabled={sendInstructionDisabled}
              title={sendInstructionDisabledReason}
              onFocus={() => {
                if (sendInstructionDisabled) {
                  setFocusedDisabledReason(sendInstructionDisabledReason);
                }
              }}
              onBlur={() => setFocusedDisabledReason(null)}
              className="crypt-btn-ghost crypt-btn-sm"
            >
              Add review focus
            </button>
          ) : (
            <button
              ref={composerBtnRef}
              type="button"
              aria-expanded={composerOpen}
              aria-controls={composerCollapseId}
              onClick={() => {
                setShowInterruptConfirm(false);
                setInterruptConfirmBinding(null);
                setComposerOpen((prev) => !prev);
              }}
              disabled={sendInstructionDisabled}
              title={sendInstructionDisabledReason}
              onFocus={() => {
                if (sendInstructionDisabled) {
                  setFocusedDisabledReason(sendInstructionDisabledReason);
                }
              }}
              onBlur={() => setFocusedDisabledReason(null)}
              className="crypt-btn-ghost crypt-btn-sm"
            >
              Send instruction
            </button>
          )}

          <button
            ref={interruptBtnRef}
            type="button"
            aria-expanded={showInterruptConfirm}
            aria-controls={interruptCollapseId}
            onClick={() => {
              setComposerOpen(false);
              if (showInterruptConfirm) {
                setShowInterruptConfirm(false);
                setInterruptConfirmBinding(null);
                return;
              }
              setStaleInterruptNotice(null);
              setInterruptConfirmBinding({
                toolCallId: skeleton.currentToolCall?.toolCallId ?? null,
              });
              setShowInterruptConfirm(true);
            }}
            disabled={interruptDisabled}
            title={interruptDisabledReason}
            onFocus={() => {
              if (interruptDisabled) {
                setFocusedDisabledReason(interruptDisabledReason);
              }
            }}
            onBlur={() => setFocusedDisabledReason(null)}
            className="crypt-btn-ghost crypt-btn-sm text-[var(--state-wait-fg)] border-[var(--arcane-amber-border)]"
          >
            Interrupt
          </button>

          <button
            type="button"
            onClick={() => onReraise?.(skeleton.skeletonId)}
            disabled={reraiseDisabled}
            title={reraiseDisabledReason}
            onFocus={() => {
              if (reraiseDisabled) {
                setFocusedDisabledReason(reraiseDisabledReason);
              }
            }}
            onBlur={() => setFocusedDisabledReason(null)}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Re-raise
          </button>

          <button
            type="button"
            onClick={() => {
              setComposerOpen(false);
              setShowInterruptConfirm(false);
              setInterruptConfirmBinding(null);
              setShowLayToRestConfirm(true);
            }}
            disabled={layToRestDisabled}
            title={layToRestDisabledReason}
            onFocus={() => {
              if (layToRestDisabled) {
                setFocusedDisabledReason(layToRestDisabledReason);
              }
            }}
            onBlur={() => setFocusedDisabledReason(null)}
            className="crypt-btn-danger crypt-btn-sm"
          >
            Lay to rest
          </button>
        </div>
      </div>
          </div>
        </div>
      </div>
    </article>
  );
}

export interface SkeletonInterruptConfirmProps {
  skeletonId: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirmation shown before interrupting a running Skeleton. It states plainly
 * that the running command's output so far will be lost, so the user can decide
 * with full information.
 */
export function SkeletonInterruptConfirm({
  skeletonId,
  onConfirm,
  onCancel,
}: SkeletonInterruptConfirmProps) {
  return (
    <div
      id={`skeleton-interrupt-confirm-${skeletonId}`}
      data-testid={`skeleton-interrupt-confirm-${skeletonId}`}
      className="crypt-notice crypt-notice--wait rounded-xl flex-col items-stretch space-y-3"
    >
      <p className="text-xs text-[var(--state-wait-fg)]">
        Interrupt now? The command this Skeleton is running will be stopped and its
        output so far will be lost. This cannot be undone.
      </p>
      <p
        data-testid={`skeleton-interrupt-expiry-notice-${skeletonId}`}
        className="text-xs text-[var(--fg-parchment)]"
      >
        Advance notice: This confirmation applies only to the current tool call and
        closes automatically when it finishes.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid={`skeleton-interrupt-now-${skeletonId}`}
          onClick={onConfirm}
          className="crypt-btn-danger crypt-btn-sm"
        >
          Interrupt now
        </button>
        <button
          id={`skeleton-interrupt-cancel-${skeletonId}`}
          type="button"
          onClick={onCancel}
          className="crypt-btn-ghost crypt-btn-sm"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export { LegionSkeletonCard as LegionCard };
export default LegionSkeletonCard;

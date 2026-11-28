"use client";

import React, { useEffect, useRef, useState } from "react";
import { CryptOrnament } from "./ui/CryptOrnament";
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
  onSendInstruction?: (skeletonId: string, instruction?: string) => void;
  onInterrupt?: (skeletonId: string) => void;
  onReraise?: (skeletonId: string) => void;
  onLayToRest?: (skeletonId: string, choice: "keep" | "discard") => void;
  onAddReviewFocus?: (skeletonId: string, focus?: string) => void;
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

export function LegionSkeletonCard({
  skeleton,
  runDone = false,
  recovering = false,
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
  const [focusedDisabledReason, setFocusedDisabledReason] = useState<string | null>(null);
  const [announceLogs, setAnnounceLogs] = useState(false);
  const [staleInterruptNotice, setStaleInterruptNotice] = useState<string | null>(null);
  const interruptBtnRef = useRef<HTMLButtonElement>(null);
  const composerBtnRef = useRef<HTMLButtonElement>(null);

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

  // Silent state check (Requirement 37.17)
  const silentSeconds = skeleton.silentSeconds ?? 0;
  const isSilent = skeleton.isSilent || silentSeconds >= 120;
  const silentDisplay = isSilent ? `Silent for ${formatClock(silentSeconds)}` : null;

  // State text, icon, and card aura
  let stateIcon = "[IDLE]";
  let stateTone: "emerald" | "amber" | "crimson" | "violet" | "neutral" = "neutral";
  let cardAuraClass = "border-white/[0.09] border-t-neutral-600";
  let skullClass = "text-ash";

  if (isRecovering) {
    stateIcon = "[RECV]";
    stateTone = "violet";
    cardAuraClass =
      "border-violet-500/45 border-t-violet-400 shadow-[0_0_20px_-8px_rgba(167,139,250,0.28)]";
    skullClass = "text-violet-400 crypt-pulse-emerald";
  } else if (isRunning || isAuditing) {
    stateIcon = isAuditing ? "[AUDIT]" : "[RUN]";
    stateTone = "emerald";
    cardAuraClass =
      "border-emerald-500/40 border-t-emerald-400 shadow-[0_0_20px_-8px_rgba(16,185,129,0.3)]";
    skullClass = "text-emerald-400 crypt-pulse-emerald";
  } else if (isAwaitingApproval || state === "queued") {
    stateIcon = isAwaitingApproval ? "[WAIT]" : "[QUEUE]";
    stateTone = "amber";
    cardAuraClass =
      "border-amber-500/45 border-t-amber-400 shadow-[0_0_20px_-8px_rgba(245,158,11,0.22)]";
    skullClass = "text-amber-400";
  } else if (isFailed || isRejected) {
    stateIcon = isRejected ? "[REJ]" : "[FAIL]";
    stateTone = "crimson";
    cardAuraClass =
      "border-rose-500/45 border-t-rose-400 shadow-[0_0_20px_-8px_rgba(244,63,94,0.22)]";
    skullClass = "text-rose-400";
  } else if (isCompleted) {
    stateIcon = "[DONE]";
    stateTone = "emerald";
    cardAuraClass = "border-emerald-500/25 border-t-emerald-300 bg-emerald-950/10";
    skullClass = "text-emerald-300";
  } else if (isLaidToRest) {
    stateIcon = "[REST]";
    stateTone = "crimson";
    cardAuraClass = "border-rose-500/30 border-t-rose-500/60";
    skullClass = "text-rose-400/80";
  } else if (isStopped) {
    stateIcon = "[STOP]";
    stateTone = "neutral";
    cardAuraClass = "border-white/15 border-t-neutral-500";
    skullClass = "text-ash";
  }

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
      setShowInterruptConfirm(false);
      setInterruptConfirmBinding(null);
      setStaleInterruptNotice(INTERRUPT_STALE_MESSAGE);
      announcePolite(INTERRUPT_STALE_MESSAGE);
      interruptBtnRef.current?.focus();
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
  const allLogs = skeleton.logs ?? [];
  const logStartIndex = Math.max(0, allLogs.length - 50);
  const tailLogs = allLogs.slice(logStartIndex);
  const displayedElapsedSeconds =
    skeleton.elapsedSeconds > 0
      ? skeleton.elapsedSeconds
      : skeletonElapsedSeconds(skeleton);
  const sessionIdText = skeleton.sessionId || "Not reported";
  const modelIdText = skeleton.modelId || "Not reported";

  return (
    <article
      data-ui-element="legion-skeleton-card"
      data-ui-state={uiState}
      data-skeleton-id={skeleton.skeletonId}
      aria-labelledby={cardTitleId}
      aria-label={`Skeleton ${role} ${skeleton.skeletonId}`}
      className={`crypt-panel border-t-2 p-5 space-y-4 font-mono text-bone ${cardAuraClass}`}
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between border-b border-white/[0.08] pb-3 gap-2">
        <div id={cardTitleId} className="flex items-center gap-2.5 flex-wrap">
          <CryptOrnament kind="skeleton-skull" className={`w-4 h-4 ${skullClass}`} />
          <span className="text-xs uppercase tracking-wider px-2 py-0.5 rounded border border-[var(--border-engraved)] bg-recessed text-parchment font-semibold">
            {role}
          </span>
          <span className="text-xs text-ash font-medium">
            {skeleton.skeletonId}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {silentDisplay && (
            <StatusPill
              tone="amber"
              icon={<span aria-hidden="true">[!]</span>}
              label={silentDisplay}
              uiState="silent"
            />
          )}
          <StatusPill
            tone={stateTone}
            pulse={isRunning || isAuditing || isRecovering}
            label={`${stateIcon} ${skeleton.state || "unknown"}`}
            uiState={uiState}
          />
          {isRecovering && (
            <StatusPill
              tone="violet"
              pulse
              icon={<span aria-hidden="true">[↻]</span>}
              label="Recovering"
              uiState="recovering"
            />
          )}
          {recoveryLabel && (
            <StatusPill
              tone="violet"
              icon={<span aria-hidden="true">[↻]</span>}
              label={recoveryLabel}
              uiState="recovered"
            />
          )}
        </div>
      </div>

      {/* kiro-cli session metadata chip (I-08) */}
      <div
        data-testid={`skeleton-session-chip-${skeleton.skeletonId}`}
        className="kiro-panel px-3 py-2 text-xs flex flex-wrap items-center gap-x-4 gap-y-1"
      >
        <span className="font-semibold text-bone uppercase tracking-wider">
          kiro-cli session
        </span>
        <span className="text-parchment">
          <span className="text-ash">Session: </span>
          <code
            data-testid={`skeleton-session-id-${skeleton.skeletonId}`}
            className={skeleton.sessionId ? "text-bone" : "text-ash"}
          >
            {sessionIdText}
          </code>
        </span>
        <span className="text-parchment">
          <span className="text-ash">Model: </span>
          <code
            data-testid={`skeleton-model-id-${skeleton.skeletonId}`}
            className={skeleton.modelId ? "text-bone" : "text-ash"}
          >
            {modelIdText}
          </code>
        </span>
      </div>

      {/* Meta Grid */}
      <div className="crypt-well grid grid-cols-2 md:grid-cols-4 gap-3 text-xs p-3">
        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Task IDs
          </span>
          <span className="text-bone mt-0.5 block">
            {skeleton.taskIds && skeleton.taskIds.length > 0
              ? skeleton.taskIds.join(", ")
              : "None"}
          </span>
        </div>

        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Attempt
          </span>
          <span className="text-bone mt-0.5 block tabular-nums">
            Attempt {skeleton.attempt || 1}
          </span>
        </div>

        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Elapsed Time
          </span>
          <span className="text-bone mt-0.5 block tabular-nums">
            {formatClock(displayedElapsedSeconds)}
          </span>
        </div>

        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Worktree
          </span>
          <span className="text-bone truncate block mt-0.5">
            {skeleton.worktree || "Not reported"}
          </span>
        </div>

        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Tool Calls
          </span>
          <span className="text-bone mt-0.5 block tabular-nums">
            {skeleton.toolCallsCount || 0}
          </span>
        </div>

        <div>
          <span className="text-dust text-xs uppercase tracking-wider block">
            Credits
          </span>
          <span className="text-bone mt-0.5 block">{creditsText}</span>
        </div>

        <div className="col-span-2">
          <span className="text-dust text-xs uppercase tracking-wider block">
            Last Event
          </span>
          <span className="text-parchment truncate block mt-0.5">
            {skeleton.lastEvent
              ? `${skeleton.lastEvent.kind || "event"} (#${skeleton.lastEvent.seq ?? 0})`
              : "No events recorded yet"}
          </span>
        </div>
      </div>

      {/* Current Tool Call */}
      <div className="space-y-1.5">
        <span className="text-xs uppercase tracking-wider text-dust block">
          Current Tool Call
        </span>
        {skeleton.currentToolCall ? (
          <div className="crypt-well border-emerald-500/30 p-3 text-xs text-amber-300 flex items-center justify-between gap-2">
            <span className="font-semibold truncate">
              Tool: {skeleton.currentToolCall.tool}
            </span>
            <span className="text-ash shrink-0 tabular-nums">
              Running for {formatClock(toolRunningSeconds)}
            </span>
          </div>
        ) : (
          <div className="crypt-well text-xs text-dust p-3">
            No active tool call
          </div>
        )}
      </div>

      {/* Optional Command Rows */}
      {skeleton.commands && skeleton.commands.length > 0 && (
        <div className="space-y-1.5">
          <span className="text-xs uppercase tracking-wider text-dust block">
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
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs uppercase tracking-wider text-dust block">
            Log Tail
          </span>
          <button
            type="button"
            data-testid={`skeleton-log-announce-toggle-${skeleton.skeletonId}`}
            aria-pressed={announceLogs}
            onClick={() => setAnnounceLogs((prev) => !prev)}
            className="crypt-btn-ghost px-2 py-0.5 text-xs rounded"
          >
            {announceLogs ? "Log announcements: On" : "Log announcements: Off"}
          </button>
        </div>
        <div
          role="log"
          aria-live={announceLogs ? "polite" : "off"}
          aria-label={`Log tail for ${role} ${skeleton.skeletonId}`}
          data-testid={`skeleton-log-${skeleton.skeletonId}`}
          tabIndex={0}
          className="crypt-well text-xs p-3 overflow-x-auto overflow-y-auto text-parchment max-h-64 leading-relaxed"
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
          ) : (
            <div className="text-dust">No logs yet</div>
          )}
        </div>
      </div>

      {/* Bottom Candidate SHA & Warden Verdict Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-recessed border border-white/[0.08] text-ash">
            <span className="text-dust">candidateSha256:</span>
            <code className={shortSha ? "text-emerald-300" : "text-dust"}>
              {shortSha ? shortSha : "pending"}
            </code>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-dust uppercase tracking-wider">Warden:</span>
          <StatusPill
            tone={verdictTone}
            icon={<span aria-hidden="true">{verdictIcon}</span>}
            label={verdictLabel}
            className="text-xs px-2 py-0"
          />
        </div>
      </div>

      {/* Focus Reason for Disabled Buttons (Requirement 37.12) */}
      {focusedDisabledReason && (
        <div className="crypt-well text-xs text-amber-300 border-amber-500/40 bg-amber-950/30 p-2.5">
          Notice: {focusedDisabledReason}
        </div>
      )}

      {/* Stale Interrupt Notice */}
      {staleInterruptNotice && (
        <div
          data-testid={`skeleton-interrupt-stale-${skeleton.skeletonId}`}
          className="crypt-well text-xs text-amber-300 border-amber-500/40 bg-amber-950/30 p-2.5"
        >
          Notice: {staleInterruptNotice}
        </div>
      )}

      {/* Interrupt Confirmation: warn that the running output will be lost */}
      {showInterruptConfirm && !showLayToRestConfirm && (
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
      )}

      {/* Instruction / review-focus composer (Requirement 37.11) */}
      {composerOpen && !showLayToRestConfirm && (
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
          }}
          className="crypt-well p-3 space-y-2"
        >
          <label
            htmlFor={`skeleton-composer-input-${skeleton.skeletonId}`}
            className="block text-xs uppercase tracking-wider text-dust"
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
            className="w-full px-3 py-2 bg-transparent text-bone placeholder-neutral-500 text-xs focus:outline-none border border-white/10 rounded"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!composerText.trim()}
              className="crypt-btn-primary px-3 py-1.5 text-xs rounded"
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
              className="crypt-btn-ghost px-3 py-1.5 text-xs rounded text-ash"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Lay to Rest Confirmation (Requirement 37.13) */}
      {showLayToRestConfirm ? (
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
      ) : (
        /* Action Buttons (Requirement 37.11) */
        <div className="flex flex-wrap gap-2 pt-2 border-t border-white/[0.08]">
          {isWarden ? (
            <button
              ref={composerBtnRef}
              type="button"
              onClick={() => setComposerOpen(true)}
              disabled={sendInstructionDisabled}
              title={sendInstructionDisabledReason}
              onFocus={() => {
                if (sendInstructionDisabled) {
                  setFocusedDisabledReason(sendInstructionDisabledReason);
                }
              }}
              onBlur={() => setFocusedDisabledReason(null)}
              className="crypt-btn-ghost px-3 py-1.5 text-xs rounded"
            >
              Add review focus
            </button>
          ) : (
            <button
              ref={composerBtnRef}
              type="button"
              onClick={() => setComposerOpen(true)}
              disabled={sendInstructionDisabled}
              title={sendInstructionDisabledReason}
              onFocus={() => {
                if (sendInstructionDisabled) {
                  setFocusedDisabledReason(sendInstructionDisabledReason);
                }
              }}
              onBlur={() => setFocusedDisabledReason(null)}
              className="crypt-btn-ghost px-3 py-1.5 text-xs rounded"
            >
              Send instruction
            </button>
          )}

          <button
            ref={interruptBtnRef}
            type="button"
            onClick={() => {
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
            className="crypt-btn-ghost px-3 py-1.5 text-xs rounded text-amber-300 border-amber-500/30 hover:border-amber-400/50"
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
            className="crypt-btn-ghost px-3 py-1.5 text-xs rounded"
          >
            Re-raise
          </button>

          <button
            type="button"
            onClick={() => setShowLayToRestConfirm(true)}
            disabled={layToRestDisabled}
            title={layToRestDisabledReason}
            onFocus={() => {
              if (layToRestDisabled) {
                setFocusedDisabledReason(layToRestDisabledReason);
              }
            }}
            onBlur={() => setFocusedDisabledReason(null)}
            className="crypt-btn-danger px-3 py-1.5 text-xs rounded"
          >
            Lay to rest
          </button>
        </div>
      )}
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
      data-testid={`skeleton-interrupt-confirm-${skeletonId}`}
      className="crypt-well border-amber-500/45 bg-amber-950/30 p-3.5 space-y-2.5"
    >
      <p className="text-xs text-amber-200">
        Interrupt now? The command this Skeleton is running will be stopped and its
        output so far will be lost. This cannot be undone.
      </p>
      <p
        data-testid={`skeleton-interrupt-expiry-notice-${skeletonId}`}
        className="text-xs text-parchment"
      >
        Advance notice: This confirmation applies only to the current tool call and
        closes automatically when it finishes.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid={`skeleton-interrupt-now-${skeletonId}`}
          onClick={onConfirm}
          className="crypt-btn-danger px-3 py-1.5 text-xs rounded"
        >
          Interrupt now
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="crypt-btn-ghost px-3 py-1.5 text-xs rounded text-ash"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export { LegionSkeletonCard as LegionCard };
export default LegionSkeletonCard;

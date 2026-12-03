"use client";

import React, { useEffect, useState } from "react";
import { formatExpiryAdvanceWarning } from "./a11y/AriaAnnouncer";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface AskData {
  askId: string;
  question: string;
  options?: string[];
  skeletonId?: string;
  taskId?: string;
  status?: "open" | "answered";
  answer?: string;
  /** Optional deadline timestamp in ms when recorded by the run. */
  expiresAt?: number;
}

export interface LegionAskCardProps {
  ask: AskData;
  /** Optional deadline in ms; falls back to `ask.expiresAt` when omitted. */
  expiresAt?: number;
  /** Resolves true when the answer was accepted. */
  onAnswer?: (askId: string, answer: string) => Promise<boolean> | boolean | void;
  disabled?: boolean;
  /** Event/replay clock timestamp in ms; when provided, expiry is judged against it. */
  referenceTimeMs?: number | null;
}

/** Computes a clamped 0..1 remaining-time scaleX ratio for GPU meters. */
export function computeAskRemainingRatio(
  diffMs: number | null,
  windowMs: number = 60_000
): number | null {
  if (diffMs === null || !Number.isFinite(diffMs)) return null;
  if (diffMs <= 0) return 0;
  const safeWindow = windowMs > 0 ? windowMs : 60_000;
  return Math.max(0, Math.min(1, diffMs / safeWindow));
}

/**
 * A question raised by the Necromancer or a Skeleton that waits for the user
 * (Requirement 28). The answer is sent to POST /api/runs/[runId]/asks.
 */
export function LegionAskCard({
  ask,
  expiresAt: expiresAtProp,
  onAnswer,
  disabled = false,
  referenceTimeMs,
}: LegionAskCardProps) {
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [liveNowMs, setLiveNowMs] = useState<number | null>(() =>
    typeof referenceTimeMs === "number" ? referenceTimeMs : null
  );
  // Window baseline for the remaining-time meter. Held as render-derived state
  // (never a ref mutated during render) so an aborted concurrent render cannot
  // commit a window that pollutes the bar for the question actually shown.
  const askId = ask.askId;
  const deadline = expiresAtProp ?? ask.expiresAt;
  // Finite-guard the deadline before the render-time windowState comparison:
  // `NaN !== NaN` is always true, so an unguarded NaN deadline would call
  // setWindowState on every render and loop forever, while past finite timestamps
  // remain valid so expired questions stay visibly expired and disabled.
  const expiresAt =
    typeof deadline === "number" && Number.isFinite(deadline) ? deadline : null;
  const [windowState, setWindowState] = useState<{
    id: string;
    expiresAt: number | null;
    windowMs: number;
  }>(() => ({ id: askId, expiresAt, windowMs: 60_000 }));
  if (windowState.id !== askId || windowState.expiresAt !== expiresAt) {
    setWindowState({ id: askId, expiresAt, windowMs: 60_000 });
  }

  useEffect(() => {
    if (typeof referenceTimeMs === "number") {
      return;
    }
    // Seed the wall clock only after mount so SSR never calls Date.now() during
    // the initial render, which would make the markup non-deterministic.
    setLiveNowMs(Date.now());
    if (expiresAt === null) {
      return;
    }
    const interval = setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [expiresAt, referenceTimeMs]);

  const isAnswered = ask.status === "answered";
  const effectiveNow =
    typeof referenceTimeMs === "number" ? referenceTimeMs : liveNowMs;
  const diffMs =
    expiresAt !== null && effectiveNow !== null ? expiresAt - effectiveNow : null;
  const windowMs =
    windowState.id === askId && windowState.expiresAt === expiresAt
      ? windowState.windowMs
      : 60_000;
  if (
    diffMs !== null &&
    diffMs > windowMs &&
    windowState.id === askId &&
    windowState.expiresAt === expiresAt
  ) {
    setWindowState({ id: askId, expiresAt, windowMs: diffMs });
  }
  const remainingRatio = computeAskRemainingRatio(diffMs, windowMs);
  const isExpiredByTime = !isAnswered && diffMs !== null && diffMs <= 0;
  const expiryWarning =
    !isAnswered && diffMs !== null && diffMs > 0
      ? formatExpiryAdvanceWarning(diffMs / 1000, 15, "Question")
      : null;

  const discreteExpiryLiveMessage = isAnswered
    ? ""
    : isExpiredByTime
    ? "Question expired before an answer was recorded."
    : expiryWarning
    ? "Question expires in under 15 seconds. Answer before the deadline."
    : "";

  const uiState = isAnswered ? "answered" : submitting ? "submitting" : "open";
  const controlsDisabled = disabled || submitting || isExpiredByTime;

  async function send(answer: string) {
    const clean = answer.trim();
    if (!clean || !onAnswer || submitting || isExpiredByTime) return;
    setSubmitting(true);
    try {
      const accepted = await onAnswer(ask.askId, clean);
      if (accepted !== false) setDraft("");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      data-testid={`legion-ask-${ask.askId}`}
      data-ui-element="legion-ask-card"
      data-ui-state={uiState}
      className={`crypt-panel rounded-2xl p-4 space-y-3 text-sm transition-[border-color,box-shadow,opacity] duration-200 ${
        isAnswered
          ? "border-[var(--border-hairline)]"
          : isExpiredByTime
          ? "border-[var(--crimson-seal-border)]"
          : "border-l-4 border-l-[var(--arcane-amber)] border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)]/25"
      } ${submitting ? "opacity-85" : ""}`.trim()}
    >
      {/* aria-busy marks only the actionable card body so the live expiry region
          below is never delayed while an answer is submitting. */}
      <div aria-busy={submitting || undefined} className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <StatusPill
            tone={isAnswered ? "neutral" : isExpiredByTime ? "crimson" : "amber"}
            pulse={submitting || (!isAnswered && !isExpiredByTime)}
            label={
              isAnswered
                ? "Answered"
                : submitting
                ? "Sending..."
                : isExpiredByTime
                ? "Expired"
                : "Needs your answer"
            }
            icon={
              <StateGlyph
                family={isAnswered ? "idle" : isExpiredByTime ? "fail" : "wait"}
                variant={isAnswered ? "check" : isExpiredByTime ? "clock" : "flame"}
              />
            }
            uiState={uiState}
          />
          {ask.skeletonId && (
            <span className="font-mono text-xs text-[var(--fg-ash)]">
              from {ask.skeletonId}
            </span>
          )}
          {ask.taskId && (
            <span className="font-mono text-xs text-[var(--fg-ash)]">
              task {ask.taskId}
            </span>
          )}
        </div>
      </div>

      {/* Smooth GPU scaleX remaining-time bar kept outside aria-live (Req 46.8) */}
      {!isAnswered && remainingRatio !== null && (
        <div
          data-testid="ask-remaining-bar"
          aria-hidden="true"
          className="crypt-meter__bar w-full"
        >
          <div
            className={`crypt-meter__fill ${
              isExpiredByTime
                ? "crypt-meter__fill--fail"
                : expiryWarning
                ? "crypt-meter__fill--wait"
                : ""
            }`.trim()}
            style={{ transform: `scaleX(${remainingRatio})` }}
          />
        </div>
      )}

      {expiryWarning && (
        <div
          data-testid="ask-expiry-warning"
          className="crypt-enter crypt-notice crypt-notice--wait rounded-xl text-xs text-[var(--state-wait-fg)]"
        >
          <StateGlyph family="wait" variant="flame" />
          <span>{expiryWarning}</span>
        </div>
      )}

      {isExpiredByTime && (
        <div
          data-testid="ask-expired-notice"
          className="crypt-enter crypt-notice crypt-notice--fail rounded-xl text-xs text-[var(--state-fail-fg)]"
        >
          <StateGlyph family="fail" variant="clock" />
          <span>Question expired before an answer was recorded.</span>
        </div>
      )}

      <p className="text-[var(--fg-bone)] whitespace-pre-wrap leading-relaxed text-sm">
        {ask.question}
      </p>

      {isAnswered ? (
        <p className="crypt-enter text-xs text-[var(--fg-parchment)] crypt-well rounded-xl p-3">
          <span className="text-[var(--fg-ash)] uppercase text-xs font-bold tracking-wider mr-2">
            Answer
          </span>
          {ask.answer ?? "(answer not recorded)"}
        </p>
      ) : (
        <div className="space-y-3">
          {ask.options && ask.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {ask.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() => send(option)}
                  className="crypt-btn-ghost crypt-btn-sm max-w-full whitespace-normal break-words text-left"
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(draft);
            }}
            className="flex flex-col sm:flex-row sm:flex-nowrap gap-2"
          >
            <label htmlFor={`ask-answer-${ask.askId}`} className="sr-only">
              Your answer
            </label>
            <input
              id={`ask-answer-${ask.askId}`}
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={controlsDisabled}
              placeholder="Type your answer"
              className="crypt-input flex-1 min-w-0 text-xs"
            />
            <button
              type="submit"
              disabled={controlsDisabled || !draft.trim()}
              className="crypt-btn-primary crypt-btn-sm whitespace-nowrap shrink-0"
            >
              {submitting ? "Sending..." : "Send answer"}
            </button>
          </form>
        </div>
      )}
      </div>

      {/* Discrete non-ticking threshold announcement (Req 46.8), kept outside the
          aria-busy action container so it is not delayed during submission. */}
      <div
        data-testid="ask-expiry-live"
        role="status"
        aria-live="polite"
        className="sr-only"
      >
        {discreteExpiryLiveMessage}
      </div>
    </div>
  );
}

export default LegionAskCard;

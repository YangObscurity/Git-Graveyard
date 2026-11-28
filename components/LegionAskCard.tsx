"use client";

import React, { useState } from "react";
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
}

export interface LegionAskCardProps {
  ask: AskData;
  /** Resolves true when the answer was accepted. */
  onAnswer?: (askId: string, answer: string) => Promise<boolean> | boolean | void;
  disabled?: boolean;
}

/**
 * A question raised by the Necromancer or a Skeleton that waits for the user
 * (Requirement 28). The answer is sent to POST /api/runs/[runId]/asks.
 */
export function LegionAskCard({ ask, onAnswer, disabled = false }: LegionAskCardProps) {
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const isAnswered = ask.status === "answered";
  const uiState = isAnswered ? "answered" : submitting ? "submitting" : "open";

  async function send(answer: string) {
    const clean = answer.trim();
    if (!clean || !onAnswer || submitting) return;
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
      className={`crypt-panel rounded-2xl p-4 sm:p-5 space-y-3.5 text-sm ${
        isAnswered
          ? "border-[var(--border-hairline)]"
          : "border-l-4 border-l-[var(--arcane-amber)] border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)]/25"
      }`}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap">
          <StatusPill
            tone={isAnswered ? "neutral" : "amber"}
            pulse={!isAnswered}
            label={isAnswered ? "Answered" : "Needs your answer"}
            icon={
              <StateGlyph
                family={isAnswered ? "idle" : "wait"}
                variant={isAnswered ? "check" : "flame"}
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

      <p className="text-[var(--fg-bone)] whitespace-pre-wrap leading-relaxed text-sm">
        {ask.question}
      </p>

      {isAnswered ? (
        <p className="text-xs text-[var(--fg-parchment)] crypt-well rounded-xl p-3">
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
                  disabled={disabled || submitting}
                  onClick={() => send(option)}
                  className="crypt-btn-ghost crypt-btn-sm"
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
            className="flex flex-col sm:flex-row gap-2"
          >
            <label htmlFor={`ask-answer-${ask.askId}`} className="sr-only">
              Your answer
            </label>
            <input
              id={`ask-answer-${ask.askId}`}
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={disabled || submitting}
              placeholder="Type your answer"
              className="crypt-input flex-1 text-xs"
            />
            <button
              type="submit"
              disabled={disabled || submitting || !draft.trim()}
              className="crypt-btn-primary crypt-btn-sm"
            >
              {submitting ? "Sending..." : "Send answer"}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export default LegionAskCard;

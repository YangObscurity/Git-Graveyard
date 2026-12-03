import React from "react";

export type StageActionBarTone = "purple" | "emerald" | "amber" | "neutral";

export interface StageActionBarProps {
  /** Short "Step N of 5 · Name" label shown as the leading badge pill. */
  stepLabel: string;
  /** One plain-English sentence describing what is happening right now. */
  statusText: string;
  /** Accent colour matching the stage's state. */
  tone?: StageActionBarTone;
  /** The single clear Next Step control for this stage. */
  primaryAction?: React.ReactNode;
  /** An optional, quieter control next to the primary action. */
  secondaryAction?: React.ReactNode;
  testId?: string;
}

// Tone-matched left border accent. `crypt-panel-engraved` already draws a 1px
// border, so `border-l-4` plus a colour on the left edge turns it into the
// stage's accent rail.
const TONE_ACCENT: Record<StageActionBarTone, string> = {
  emerald: "border-l-[var(--state-risen-border)]",
  amber: "border-l-[var(--arcane-amber-border)]",
  purple: "border-l-[var(--spectral-violet-border)]",
  neutral: "border-l-[var(--border-engraved)]",
};

// Tone-matched badge pill for the step label.
const TONE_BADGE: Record<StageActionBarTone, string> = {
  emerald:
    "text-[var(--state-risen-fg)] border-[var(--state-risen-border)] bg-[var(--state-risen-bg)]",
  amber:
    "text-[var(--state-wait-fg)] border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)]",
  purple:
    "text-[var(--fg-bone)] border-[var(--spectral-violet-border)] bg-[var(--spectral-violet-dim)]",
  neutral:
    "text-[var(--state-idle-fg)] border-[var(--border-engraved)] bg-[rgba(241,236,226,0.06)]",
};

function stripStepPrefix(stepLabel: string): string {
  return stepLabel
    .replace(/^\s*Step\s+\d+\s+of\s+\d+(?:\s*[·\-–—:]\s*)?/i, "")
    .trim();
}

/**
 * A calm, single-row guidance bar pinned to the top of a post-start pipeline
 * stage. It summarizes the current stage state and what the user should do next.
 */
export function StageActionBar({
  stepLabel,
  statusText,
  tone = "neutral",
  primaryAction,
  secondaryAction,
  testId,
}: StageActionBarProps) {
  const stageBadge = stripStepPrefix(stepLabel);

  return (
    <div
      data-testid={testId}
      data-ui-element="stage-action-bar"
      data-ui-variant={tone}
      className={`crypt-panel-engraved rounded-2xl border-l-4 ${TONE_ACCENT[tone]} px-4 py-2.5 sm:px-5 sm:py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 min-w-0">
        {stageBadge ? (
          <span
            className={`inline-flex items-center px-2.5 py-1 rounded-full border text-xs font-bold whitespace-nowrap shrink-0 ${TONE_BADGE[tone]}`}
          >
            {stageBadge}
          </span>
        ) : null}
        <span className="text-xs sm:text-sm text-[var(--fg-parchment)] leading-relaxed">
          {statusText}
        </span>
      </div>
      {(primaryAction || secondaryAction) && (
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {primaryAction}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}

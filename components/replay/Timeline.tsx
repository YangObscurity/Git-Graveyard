"use client";

import React from "react";
import {
  formatReplayReadout,
  type ReplayPacing,
  type ReplaySpeed,
} from "@/lib/ui/replay-clock";
import { isShortcutsDisabled } from "@/lib/a11y/shortcuts";

export interface TimelineKeyboardContext {
  cursor: number;
  total: number;
  onCursorChange: (nextCursor: number) => void;
  onTogglePlay: () => void;
}

export interface TimelineKeyEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: EventTarget | { tagName?: string; isContentEditable?: boolean } | null;
  preventDefault?: () => void;
}

function isTextEditableTarget(target: TimelineKeyEventLike["target"]): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = (el.tagName || "").toUpperCase();
  return tag === "TEXTAREA" || tag === "SELECT" || tag === "OPTION";
}

function isButtonSpaceTarget(
  target: TimelineKeyEventLike["target"],
  event: TimelineKeyEventLike
): boolean {
  if (!target || typeof target !== "object") return false;
  const tag = ((target as { tagName?: string }).tagName || "").toUpperCase();
  if (tag !== "BUTTON" && tag !== "A") return false;
  return event.key === " " || event.code === "Space";
}

/**
 * Handles Timeline keyboard shortcuts:
 * Space = play/pause, ArrowLeft/ArrowRight = step -1/+1, Home/End = 0/total.
 */
export function handleTimelineKeyDown(
  event: TimelineKeyEventLike,
  ctx: TimelineKeyboardContext
): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isTextEditableTarget(event.target)) return false;
  if (isButtonSpaceTarget(event.target, event)) return false;

  const targetObj = event.target as { tagName?: string; type?: string } | null;
  const isTextInput =
    targetObj?.tagName?.toUpperCase() === "INPUT" &&
    targetObj?.type !== "range";
  if (isTextInput) return false;

  const clampedMax = Math.max(0, ctx.total);

  if (event.key === " " || event.code === "Space") {
    event.preventDefault?.();
    ctx.onTogglePlay();
    return true;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault?.();
    ctx.onCursorChange(Math.max(0, ctx.cursor - 1));
    return true;
  }
  if (event.key === "ArrowRight") {
    event.preventDefault?.();
    ctx.onCursorChange(Math.min(clampedMax, ctx.cursor + 1));
    return true;
  }
  if (event.key === "Home") {
    event.preventDefault?.();
    ctx.onCursorChange(0);
    return true;
  }
  if (event.key === "End") {
    event.preventDefault?.();
    ctx.onCursorChange(clampedMax);
    return true;
  }
  return false;
}

/** Normalized 0..1 progress ratio for GPU scaleX timeline scrubber fills. */
export function computeTimelineProgressRatio(cursor: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(cursor) || cursor <= 0) return 0;
  return Math.max(0, Math.min(1, cursor / total));
}

export interface TimelineProps {
  events: readonly unknown[];
  cursor: number;
  onCursorChange: (nextCursor: number) => void;
  playing: boolean;
  onTogglePlay: () => void;
  pacing: ReplayPacing;
  onPacingChange: (pacing: ReplayPacing) => void;
  speed: ReplaySpeed;
  onSpeedChange: (speed: ReplaySpeed) => void;
  live?: boolean;
  isFollowingLive?: boolean;
  onJumpLive?: () => void;
  onUserInteract?: () => void;
  reducedMotion?: boolean;
  className?: string;
}

export function Timeline({
  events,
  cursor,
  onCursorChange,
  playing,
  onTogglePlay,
  pacing,
  onPacingChange,
  speed,
  onSpeedChange,
  live = false,
  isFollowingLive = false,
  onJumpLive,
  onUserInteract,
  reducedMotion = false,
  className = "",
}: TimelineProps) {
  const total = events.length;
  const clampedCursor = Math.max(0, Math.min(total, Math.floor(cursor)));
  const progressRatio = computeTimelineProgressRatio(clampedCursor, total);
  const immediateReadout = formatReplayReadout(events, clampedCursor);

  const currentEvent =
    clampedCursor > 0 && clampedCursor <= total
      ? events[clampedCursor - 1]
      : undefined;
  const currentSeq =
    currentEvent &&
    typeof currentEvent === "object" &&
    typeof (currentEvent as { seq?: unknown }).seq === "number" &&
    Number.isFinite((currentEvent as { seq: number }).seq)
      ? `#${(currentEvent as { seq: number }).seq}`
      : null;

  // Keep elapsed time outside aria-live (Req 46.8); announce only discrete
  // playback state or paused step position.
  const discreteAnnouncement = playing
    ? "Replay playing"
    : clampedCursor === 0 || total === 0
    ? `Replay paused at 0 of ${total}`
    : currentSeq
    ? `Event ${clampedCursor} of ${total}, ${currentSeq}`
    : `Event ${clampedCursor} of ${total}`;

  function onKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    if (isShortcutsDisabled()) return;
    const handled = handleTimelineKeyDown(e, {
      cursor: clampedCursor,
      total,
      onCursorChange: (next) => {
        onUserInteract?.();
        onCursorChange(next);
      },
      onTogglePlay: () => {
        onUserInteract?.();
        onTogglePlay();
      },
    });
    if (handled) {
      e.stopPropagation();
    }
  }

  return (
    <section
      data-testid="replay-timeline"
      aria-label="Replay timeline controls"
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={`crypt-panel p-3.5 flex flex-col gap-3 focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="group"
          aria-label="Playback transport"
          className="flex flex-wrap items-center gap-2"
        >
          <button
            type="button"
            data-testid="timeline-first"
            aria-label="First event"
            disabled={clampedCursor <= 0}
            onClick={() => {
              onUserInteract?.();
              onCursorChange(0);
            }}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            <span aria-hidden="true">|&lt;</span> First
          </button>

          <button
            type="button"
            data-testid="timeline-prev"
            aria-label="Previous event"
            disabled={clampedCursor <= 0}
            onClick={() => {
              onUserInteract?.();
              onCursorChange(Math.max(0, clampedCursor - 1));
            }}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            <span aria-hidden="true">&lt;</span> Previous
          </button>

          <button
            type="button"
            data-testid="timeline-play-pause"
            aria-label={playing ? "Pause replay" : "Play replay"}
            aria-pressed={playing}
            disabled={total === 0}
            onClick={() => {
              onUserInteract?.();
              onTogglePlay();
            }}
            className="crypt-btn-primary crypt-btn-sm min-w-[82px]"
          >
            {playing ? "Pause" : "Play"}
          </button>

          <button
            type="button"
            data-testid="timeline-next"
            aria-label="Next event"
            disabled={clampedCursor >= total}
            onClick={() => {
              onUserInteract?.();
              onCursorChange(Math.min(total, clampedCursor + 1));
            }}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Next <span aria-hidden="true">&gt;</span>
          </button>

          {live && (
            <button
              type="button"
              data-testid="timeline-live"
              aria-label="Live — jump to live tail"
              aria-pressed={isFollowingLive}
              onClick={() => {
                onUserInteract?.();
                onJumpLive?.();
              }}
              className={
                isFollowingLive
                  ? "crypt-btn-primary crypt-btn-sm"
                  : "crypt-btn-ghost crypt-btn-sm"
              }
            >
              Live
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <label htmlFor="timeline-pacing-select" className="text-xs text-ash">
              Pacing
            </label>
            <select
              id="timeline-pacing-select"
              data-testid="timeline-pacing"
              aria-label="Replay pacing"
              value={pacing}
              onChange={(e) => {
                onUserInteract?.();
                onPacingChange(e.target.value as ReplayPacing);
              }}
              className={`rounded-md bg-[var(--bg-recessed)] border border-[var(--border-control)] px-2 py-1 text-xs text-bone hover:border-[var(--border-engraved)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
                reducedMotion ? "" : "transition-colors"
              }`.trim()}
            >
              <option value="real">Real</option>
              <option value="even">Even</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            <label htmlFor="timeline-speed-select" className="text-xs text-ash">
              Speed
            </label>
            <select
              id="timeline-speed-select"
              data-testid="timeline-speed"
              aria-label="Replay speed"
              value={String(speed)}
              onChange={(e) => {
                onUserInteract?.();
                const parsed = Number(e.target.value);
                onSpeedChange(
                  parsed === 2 || parsed === 4 ? parsed : 1
                );
              }}
              className={`rounded-md bg-[var(--bg-recessed)] border border-[var(--border-control)] px-2 py-1 text-xs text-bone hover:border-[var(--border-engraved)] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
                reducedMotion ? "" : "transition-colors"
              }`.trim()}
            >
              <option value="1">1x</option>
              <option value="2">2x</option>
              <option value="4">4x</option>
            </select>
          </div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex-1 space-y-1.5">
          <input
            type="range"
            data-testid="timeline-slider"
            aria-label="Event cursor"
            min={0}
            max={total}
            step={1}
            value={clampedCursor}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={clampedCursor}
            aria-valuetext={immediateReadout}
            disabled={total === 0}
            onChange={(e) => {
              onUserInteract?.();
              onCursorChange(Number(e.target.value));
            }}
            className="w-full accent-[var(--kiro-purple)] cursor-pointer"
          />
          <div className="crypt-meter__bar" aria-hidden="true">
            <div
              className="crypt-meter__fill"
              style={{
                transform: `scaleX(${progressRatio})`,
                background: "var(--kiro-purple)",
              }}
            />
          </div>
        </div>

        <div
          data-testid="timeline-readout"
          className="font-mono text-xs text-bone t-num whitespace-nowrap shrink-0"
        >
          {immediateReadout}
        </div>
        <span
          data-testid="timeline-status-announcement"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
        >
          {discreteAnnouncement}
        </span>
      </div>

      <div className="text-xs text-dust flex flex-wrap items-center gap-3">
        <span>
          Keys: <kbd className="crypt-kbd">Space</kbd> play/pause ·{" "}
          <kbd className="crypt-kbd">&larr;/&rarr;</kbd> step ·{" "}
          <kbd className="crypt-kbd">Home/End</kbd> bounds
        </span>
      </div>
    </section>
  );
}

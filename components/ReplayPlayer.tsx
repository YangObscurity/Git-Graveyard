"use client";

import React, { useEffect, useState, useMemo, useCallback, useRef } from "react";
import Link from "next/link";
import type { EventEnvelope } from "@/lib/events/types";
import { ReplayStage } from "@/components/replay/ReplayStage";
import {
  nextDelayMs,
  type ReplayPacing,
  type ReplaySpeed,
} from "@/lib/ui/replay-clock";
import { summarizeEvent } from "@/lib/ui/event-summary";
import { routes } from "@/lib/ui/run-routes";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill } from "@/components/ui/StatusPill";
import { SealBadge } from "@/components/ui/SealBadge";
import {
  isShortcutsDisabled,
  subscribeShortcutsPreference,
} from "@/lib/a11y/shortcuts";
import { announcePolite } from "@/components/a11y/AriaAnnouncer";

/** Returns true when system or page-level reduced motion is active. */
export function isReducedMotionPreferred(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (
    document.documentElement.getAttribute("data-ui-reduced-motion") === "true"
  ) {
    return true;
  }
  try {
    return (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

export interface ReplayPlayerProps {
  runId: string;
  initialEvents?: EventEnvelope[];
  from?: number;
  to?: number;
  autoPlay?: boolean;
  /** Explicit error message (tests and SSR); when omitted the player fetches. */
  initialError?: string | null;
  /** Start the stage's 10-second 2x intro from the first event on load. */
  intro?: boolean;
}

export interface ReplayTimelineEvent {
  type: "event";
  event: EventEnvelope;
}

export interface ReplayTimelineGap {
  type: "gap";
  fromSeq: number;
  toSeq: number;
}

export type ReplayTimelineItem = ReplayTimelineEvent | ReplayTimelineGap;

export function buildReplayTimeline(
  events: EventEnvelope[],
  expectedStartSeq: number = 1
): ReplayTimelineItem[] {
  if (!events || events.length === 0) {
    return [];
  }
  // Requirement 33.1: render strictly in seq order
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const items: ReplayTimelineItem[] = [];

  // Requirement 33.2: render visible gap at missing seq numbers
  if (sorted[0].seq > expectedStartSeq) {
    items.push({
      type: "gap",
      fromSeq: expectedStartSeq,
      toSeq: sorted[0].seq - 1,
    });
  }

  for (let i = 0; i < sorted.length; i++) {
    items.push({
      type: "event",
      event: sorted[i],
    });
    if (i < sorted.length - 1) {
      const currentSeq = sorted[i].seq;
      const nextSeq = sorted[i + 1].seq;
      if (nextSeq > currentSeq + 1) {
        items.push({
          type: "gap",
          fromSeq: currentSeq + 1,
          toSeq: nextSeq - 1,
        });
      }
    }
  }
  return items;
}

/** Resolves the 1-based playbackIndex boundary that places `targetSeq` at the cursor. */
export function resolveEventSeekPlaybackIndex(
  timeline: readonly ReplayTimelineItem[],
  targetSeq: number
): number | null {
  for (let i = 0; i < timeline.length; i++) {
    const item = timeline[i];
    if (item.type === "event" && item.event.seq === targetSeq) {
      return i + 1;
    }
  }
  return null;
}

/** Resolves scrollIntoView behavior honoring reduced-motion preference (Req 46.17). */
export function resolveScrollBehavior(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? "auto" : "smooth";
}

/**
 * Computes the target scrollTop to bring a row into view inside its own scroll
 * container (`block: "nearest"` semantics with optional bottom clearance for
 * fade overlays). Returns null when the row is already fully visible.
 */
export function computeNearestContainerScrollTop(
  containerScrollTop: number,
  containerClientHeight: number,
  rowTop: number,
  rowHeight: number,
  bottomClearance: number = 0
): number | null {
  if (!Number.isFinite(containerClientHeight) || containerClientHeight <= 0) {
    return null;
  }
  const rowBottom = rowTop + rowHeight;
  const viewTop = containerScrollTop;
  const viewBottom = containerScrollTop + containerClientHeight - Math.max(0, bottomClearance);
  if (rowTop < viewTop) {
    return Math.max(0, rowTop - 8);
  }
  if (rowBottom > viewBottom) {
    return Math.max(0, rowBottom - containerClientHeight + Math.max(0, bottomClearance));
  }
  return null;
}

/**
 * Scrolls `row` into view strictly inside `container` without ever scrolling
 * the outer page or document viewport.
 */
export function scrollRowIntoLogContainer(
  container: HTMLElement | null,
  row: HTMLElement | null,
  behavior: ScrollBehavior,
  bottomClearance: number = 32
): boolean {
  if (!container || !row) return false;
  let rowTop: number | null = null;
  let rowHeight: number | null = null;
  if (
    typeof container.getBoundingClientRect === "function" &&
    typeof row.getBoundingClientRect === "function"
  ) {
    const cRect = container.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    if (rRect.height > 0 && container.clientHeight > 0) {
      rowTop = rRect.top - cRect.top + container.scrollTop;
      rowHeight = rRect.height;
    }
  }
  if (rowTop === null || rowHeight === null) {
    if (typeof row.offsetTop === "number" && typeof row.offsetHeight === "number") {
      rowTop = row.offsetTop - (container.offsetTop ?? 0);
      rowHeight = row.offsetHeight;
    }
  }
  if (rowTop === null || rowHeight === null) return false;
  const nextTop = computeNearestContainerScrollTop(
    container.scrollTop ?? 0,
    container.clientHeight ?? 0,
    rowTop,
    rowHeight,
    bottomClearance
  );
  if (nextTop === null) return false;
  if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: nextTop, behavior });
  } else {
    container.scrollTop = nextTop;
  }
  return true;
}

export function formatTimeMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function formatTimestamp(ts?: number | null): string {
  if (!ts) {
    return "unknown";
  }
  try {
    return new Date(ts).toISOString();
  } catch {
    return String(ts);
  }
}

function getEventKindBadgeClass(kind: string): string {
  const k = kind.toLowerCase();
  if (k.startsWith("admin.") || k.includes("error") || k.includes("exceeded") || k.includes("fail")) {
    return "bg-rose-950/60 text-[var(--state-fail-fg)] border-[var(--crimson-seal-border)]";
  }
  if (k.startsWith("skeleton.") || k.startsWith("gate.") || k.startsWith("verdict")) {
    return "bg-[var(--state-risen-bg)] text-[var(--state-risen-fg)] border-[var(--state-risen-border)]";
  }
  if (k.startsWith("pact.") || k.startsWith("necromancer.")) {
    return "bg-[var(--spectral-violet-dim)] text-bone border-[var(--spectral-violet-border)]";
  }
  if (k.startsWith("run.") || k.startsWith("artifact.")) {
    return "bg-amber-950/50 text-[var(--state-wait-fg)] border-[var(--arcane-amber-border)]";
  }
  return "bg-[var(--bg-recessed)] text-parchment border-[var(--border-engraved)]";
}

export function getEventKindIcon(kind: string): string {
  const k = kind.toLowerCase();
  if (k.startsWith("admin.") || k.includes("error") || k.includes("exceeded") || k.includes("fail")) {
    return "[!]";
  }
  if (k.startsWith("skeleton.") || k.startsWith("gate.") || k.startsWith("verdict")) {
    return "[✓]";
  }
  if (k.startsWith("pact.") || k.startsWith("necromancer.")) {
    return "[◆]";
  }
  if (k.startsWith("run.") || k.startsWith("artifact.")) {
    return "[•]";
  }
  return "[·]";
}

function mapEventToChapter(kind: string): "Tomb" | "Pact" | "Legion" | "Relic" | null {
  const k = kind.toLowerCase();
  if (k.includes("certificate") || k.includes("grimoire") || k.includes("command")) {
    return "Tomb";
  }
  if (k.startsWith("pact.")) {
    return "Pact";
  }
  if (k.startsWith("skeleton.") || k.startsWith("task.") || k.startsWith("necromancer.")) {
    return "Legion";
  }
  if (k.startsWith("artifact.") || k === "run.done" || k.startsWith("report.")) {
    return "Relic";
  }
  return null;
}

const SPEED_OPTIONS = [1, 2, 4, 8] as const;

export function ReplayPlayer({
  runId,
  initialEvents,
  from,
  to,
  autoPlay = false,
  initialError,
  intro = false,
}: ReplayPlayerProps) {
  const [events, setEvents] = useState<EventEnvelope[]>(initialEvents ?? []);
  const [loading, setLoading] = useState<boolean>(initialEvents === undefined);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const timeline = useMemo(() => {
    const startSeq = typeof from === "number" ? from : 1;
    return buildReplayTimeline(events, startSeq);
  }, [events, from]);

  // Playback state: index points to the visible boundary in timeline
  const [playbackIndex, setPlaybackIndex] = useState<number>(() => {
    const startSeq = typeof from === "number" ? from : 1;
    return buildReplayTimeline(initialEvents ?? [], startSeq).length;
  });
  const [isPlaying, setIsPlaying] = useState<boolean>(autoPlay);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
  const [pacing, setPacing] = useState<ReplayPacing>("even");
  const [elapsedReplayMs, setElapsedReplayMs] = useState<number>(0);
  const [shortcutsDisabled, setShortcutsDisabled] = useState<boolean>(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(false);
  const activeCursorRowRef = useRef<HTMLDivElement | null>(null);
  const eventLogRef = useRef<HTMLDivElement | null>(null);
  // The transport deck's play/pause button. "Replay from start" moves keyboard
  // focus here so it stays inside the player instead of dropping to <body>.
  const togglePlayBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevPlaybackIndexRef = useRef<number | null>(null);
  const prevTimelineLengthRef = useRef<number>(timeline.length);

  useEffect(() => {
    setShortcutsDisabled(isShortcutsDisabled());
    return subscribeShortcutsPreference((disabled) => {
      setShortcutsDisabled(disabled);
    });
  }, []);

  useEffect(() => {
    const syncMotion = () => {
      setReducedMotion(isReducedMotionPreferred());
    };
    syncMotion();

    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    mq?.addEventListener?.("change", syncMotion);

    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncMotion)
        : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-ui-reduced-motion"],
    });

    return () => {
      mq?.removeEventListener?.("change", syncMotion);
      observer?.disconnect();
    };
  }, []);

  // Requirement 33.11: Retrieve stored events via GET /api/runs/{runId}/events with from and to as JSON
  useEffect(() => {
    if (initialEvents !== undefined) {
      setEvents(initialEvents);
      const startSeq = typeof from === "number" ? from : 1;
      setPlaybackIndex(buildReplayTimeline(initialEvents, startSeq).length);
      return;
    }

    let cancelled = false;

    async function fetchEvents() {
      try {
        setLoading(true);
        setError(null);
        const fromVal = typeof from === "number" ? from : 1;
        const toVal = typeof to === "number" ? to : 1000000;
        const url = `/api/runs/${encodeURIComponent(runId)}/events?from=${encodeURIComponent(
          fromVal
        )}&to=${encodeURIComponent(toVal)}`;

        const res = await fetch(url, {
          headers: {
            Accept: "application/json",
          },
        });

        if (!res.ok) {
          if (!cancelled) {
            // Requirement 39.6: error state in plain words
            setError("Unable to read event log.");
            setLoading(false);
          }
          return;
        }

        const data = await res.json();
        if (!cancelled) {
          if (Array.isArray(data)) {
            setEvents(data);
            const startSeq = typeof from === "number" ? from : 1;
            setPlaybackIndex(buildReplayTimeline(data, startSeq).length);
          } else {
            setEvents([]);
            setPlaybackIndex(0);
          }
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setError("Unable to read event log.");
          setLoading(false);
        }
      }
    }

    fetchEvents();
    return () => {
      cancelled = true;
    };
  }, [runId, initialEvents, from, to]);

  // Check if run was killed (Requirement 39.5)
  const isKilled = useMemo(() => {
    return events.some(
      (e) =>
        e.kind === "admin.kill" ||
        (e.kind === "run.done" &&
          (e.data as Record<string, unknown>)?.outcome === "killed")
    );
  }, [events]);

  // Visible items based on playback index
  const visibleItems = useMemo(() => {
    const count = Math.min(playbackIndex, timeline.length);
    return timeline.slice(0, count);
  }, [timeline, playbackIndex]);

  // The stage and the event list share one cursor: playbackIndex.
  const stageEvents = useMemo(
    () =>
      timeline
        .filter((item): item is ReplayTimelineEvent => item.type === "event")
        .map((item) => item.event),
    [timeline]
  );
  const stageCursor = useMemo(
    () => visibleItems.filter((item) => item.type === "event").length,
    [visibleItems]
  );

  // Autoplay ticker driven by shared replay-clock pacing & speed
  useEffect(() => {
    if (!isPlaying) {
      return;
    }
    if (playbackIndex >= timeline.length) {
      setIsPlaying(false);
      return;
    }
    const nextItem = timeline[playbackIndex];
    const delayMs =
      nextItem?.type === "event"
        ? Math.max(
            16,
            nextDelayMs(stageEvents, stageCursor, {
              pacing,
              speed: playbackSpeed,
            })
          )
        : Math.max(100, Math.floor(1000 / Math.max(1, playbackSpeed)));

    const timer = setTimeout(() => {
      setPlaybackIndex((prev) => {
        if (prev >= timeline.length) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
      setElapsedReplayMs((prev) => prev + delayMs * playbackSpeed);
    }, delayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [isPlaying, playbackIndex, timeline, stageEvents, stageCursor, pacing, playbackSpeed]);
  const handleStageCursorChange = useCallback(
    (nextCursor: number) => {
      const target = Math.max(0, Math.min(stageEvents.length, Math.floor(nextCursor)));
      if (target === 0) {
        setPlaybackIndex(0);
        return;
      }
      let seen = 0;
      for (let i = 0; i < timeline.length; i++) {
        if (timeline[i].type === "event") {
          seen += 1;
          if (seen === target) {
            setPlaybackIndex(i + 1);
            return;
          }
        }
      }
      setPlaybackIndex(timeline.length);
    },
    [stageEvents.length, timeline]
  );
  const [introTrigger, setIntroTrigger] = useState<number>(0);
  useEffect(() => {
    if (intro && stageEvents.length > 0) {
      setIsPlaying(false);
      setIntroTrigger((n) => (n === 0 ? 1 : n));
    }
  }, [intro, stageEvents.length]);

  const lastVisibleEvent = useMemo(() => {
    for (let i = visibleItems.length - 1; i >= 0; i--) {
      const item = visibleItems[i];
      if (item.type === "event") {
        return item.event;
      }
    }
    return null;
  }, [visibleItems]);

  const isAtEnd = visibleItems.length === timeline.length && timeline.length > 0;

  const handleTogglePlay = useCallback(() => {
    if (timeline.length === 0) return;
    if (isAtEnd && !isPlaying) {
      setPlaybackIndex(1);
      setElapsedReplayMs(0);
      setIsPlaying(true);
      announcePolite("Replay started.");
    } else {
      const next = !isPlaying;
      setIsPlaying(next);
      announcePolite(next ? "Replay playing." : "Replay paused.");
    }
  }, [isAtEnd, isPlaying, timeline.length]);

  const handleStepForward = useCallback(() => {
    setIsPlaying(false);
    setPlaybackIndex((prev) => Math.min(timeline.length, prev + 1));
    announcePolite("Stepped forward in replay.");
  }, [timeline.length]);

  const handleStepBackward = useCallback(() => {
    setIsPlaying(false);
    setPlaybackIndex((prev) => Math.max(0, prev - 1));
    announcePolite("Stepped back in replay.");
  }, []);

  const handleSeekToEventSeq = useCallback(
    (seq: number) => {
      const nextIndex = resolveEventSeekPlaybackIndex(timeline, seq);
      if (nextIndex === null) return;
      setIsPlaying(false);
      setPlaybackIndex(nextIndex);
      announcePolite(`Jumped to event ${seq}.`);
    },
    [timeline]
  );

  // Keep the active cursor row in view inside the event-log container itself
  // (never scrolling the page viewport). Runs both on initial hydration (e.g.
  // landing at 151/151) and whenever playbackIndex advances or seeks.
  useEffect(() => {
    const prevLen = prevTimelineLengthRef.current;
    prevTimelineLengthRef.current = timeline.length;

    const changed = prevPlaybackIndexRef.current !== playbackIndex;
    const firstHydration =
      prevPlaybackIndexRef.current === null || (prevLen === 0 && timeline.length > 0);
    prevPlaybackIndexRef.current = playbackIndex;

    if (!changed && !firstHydration) return;

    const behavior: ScrollBehavior = firstHydration
      ? "auto"
      : resolveScrollBehavior(reducedMotion || isReducedMotionPreferred());
    scrollRowIntoLogContainer(eventLogRef.current, activeCursorRowRef.current, behavior, 32);
  }, [playbackIndex, timeline.length, reducedMotion]);

  // Keyboard shortcuts: Space (Play/Pause), ArrowRight (+1), ArrowLeft (-1)
  useEffect(() => {
    if (typeof window === "undefined" || shortcutsDisabled) return;
    function onKeyDown(e: KeyboardEvent) {
      if (isShortcutsDisabled()) return;
      const target = e.target as HTMLElement | null;
      // Keys pressed on interactive controls inside the stage are handled by the stage/timeline;
      // allow global shortcuts when focus rests on the programmatic stage container itself.
      if (
        target &&
        typeof target.closest === "function" &&
        target.closest('[data-testid="replay-stage"]') &&
        target.getAttribute?.("data-testid") !== "replay-stage"
      ) {
        return;
      }
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        target &&
        (target.tagName === "BUTTON" ||
          target.tagName === "A" ||
          target.tagName === "SUMMARY") &&
        (e.code === "Space" || e.code === "Enter")
      ) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.code === "ArrowRight") {
        e.preventDefault();
        handleStepForward();
      } else if (e.code === "ArrowLeft") {
        e.preventDefault();
        handleStepBackward();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutsDisabled, handleTogglePlay, handleStepForward, handleStepBackward]);

  const seqBounds = useMemo(() => {
    if (events.length === 0) {
      return { fromSeq: from ?? 1, toSeq: to ?? 0 };
    }
    const sorted = [...events].sort((a, b) => a.seq - b.seq);
    return {
      fromSeq: sorted[0].seq,
      toSeq: sorted[sorted.length - 1].seq,
    };
  }, [events, from, to]);

  const chapterMarkers = useMemo(() => {
    const markers: { label: "Tomb" | "Pact" | "Legion" | "Relic"; index: number; pct: number }[] = [];
    const seen = new Set<string>();
    const total = Math.max(1, timeline.length);
    timeline.forEach((item, idx) => {
      if (item.type !== "event") return;
      const chapter = mapEventToChapter(item.event.kind);
      if (chapter && !seen.has(chapter)) {
        seen.add(chapter);
        markers.push({
          label: chapter,
          index: idx + 1,
          pct: Math.round(((idx + 1) / total) * 100),
        });
      }
    });
    if (markers.length === 0 && timeline.length > 0) {
      return [
        { label: "Tomb" as const, index: 1, pct: 10 },
        { label: "Pact" as const, index: Math.max(1, Math.floor(timeline.length * 0.35)), pct: 35 },
        { label: "Legion" as const, index: Math.max(1, Math.floor(timeline.length * 0.65)), pct: 65 },
        { label: "Relic" as const, index: timeline.length, pct: 100 },
      ];
    }
    return markers;
  }, [timeline]);

  const uiState: "loading" | "playing" | "paused" | "ended" | "error" = loading
    ? "loading"
    : error
    ? "error"
    : isPlaying
    ? "playing"
    : isAtEnd
    ? "ended"
    : "paused";
  const uiVariant = `${playbackSpeed}x`;

  // Requirement 33.7: persistent "Replay" banner and no run action buttons
  const renderBanner = () => {
    const originalTimeDisplay = lastVisibleEvent
      ? formatTimestamp(lastVisibleEvent.ts)
      : events.length > 0
      ? formatTimestamp(events[0].ts)
      : "none";

    return (
      <div
        data-testid="replay-banner"
        className="sticky top-16 z-30 border-b border-[var(--border-engraved)] bg-[var(--bg-glass)] backdrop-blur-md shadow-lg"
      >
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <StatusPill
              tone="amber"
              pulse={isPlaying && !reducedMotion}
              icon={<span aria-hidden="true">{isPlaying ? "▶" : "❚❚"}</span>}
              label="Replay"
              testId="replay-badge"
              uiState={uiState}
            />
            <span
              data-testid="replay-run-id"
              className="text-sm font-semibold text-bone"
            >
              Run: {runId}
            </span>
            {events.length > 0 ? (
              <span className="crypt-well rounded-lg px-2.5 py-0.5 text-xs text-ash tabular-nums">
                seq {seqBounds.fromSeq}..{seqBounds.toSeq}
              </span>
            ) : null}
          </div>

          {/* Requirement 33.9: show both replay time and original time */}
          <div className="flex flex-wrap items-center gap-2.5 text-xs text-ash">
            <span
              data-testid="replay-time"
              className="crypt-well rounded-lg px-3 py-1 text-[var(--state-risen-fg)] tabular-nums"
            >
              Replay time: {formatTimeMs(elapsedReplayMs)}
            </span>
            <span
              data-testid="original-time"
              className="crypt-well rounded-lg px-3 py-1 text-parchment tabular-nums"
            >
              Original time: {originalTimeDisplay}
            </span>
            {!loading && !error && !isAtEnd && timeline.length > 0 ? (
              <Link
                href={`/runs/${encodeURIComponent(runId)}/relic`}
                data-testid="replay-banner-skip-relic"
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-ghost crypt-btn-sm rounded-lg text-xs whitespace-nowrap"
              >
                Skip to Reliquary →
              </Link>
            ) : null}
            {!loading && !error && isAtEnd && timeline.length > 0 ? (
              <Link
                href={`/runs/${encodeURIComponent(runId)}/relic`}
                data-testid="replay-banner-next-relic"
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-primary crypt-btn-sm rounded-xl text-xs whitespace-nowrap"
              >
                Next: View Reliquary →
              </Link>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  const renderTransportBar = () => {
    if (timeline.length === 0) return null;
    const progressRatio = Math.max(
      0,
      Math.min(1, Math.min(playbackIndex, timeline.length) / Math.max(1, timeline.length))
    );

    return (
      <div
        data-testid="replay-transport-bar"
        className="sticky bottom-0 z-30 border-t border-[var(--border-engraved)] bg-[var(--bg-glass)] backdrop-blur-md shadow-[0_-8px_28px_-12px_rgba(0,0,0,0.85)]"
      >
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 py-2 min-h-14 xl:h-14 flex flex-wrap xl:flex-nowrap items-center justify-between gap-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="replay-toggle-play"
              ref={togglePlayBtnRef}
              onClick={handleTogglePlay}
              className="crypt-btn-primary crypt-btn-sm rounded-xl font-mono"
            >
              {isPlaying ? "Pause" : isAtEnd ? "Replay Again" : "Play"}
            </button>
            <button
              type="button"
              onClick={handleStepBackward}
              disabled={playbackIndex <= 0}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl font-mono"
            >
              Step -1
            </button>
            <button
              type="button"
              data-testid="replay-step-forward"
              disabled={isAtEnd}
              onClick={handleStepForward}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl font-mono"
            >
              Step +1
            </button>
            {stageEvents.length > 0 && (
              <button
                type="button"
                data-testid="replay-play-intro"
                onClick={() => {
                  setIsPlaying(false);
                  setIntroTrigger((n) => n + 1);
                }}
                className={`crypt-btn-ghost crypt-btn-sm rounded-xl font-mono ${
                  reducedMotion ? "transition-none" : "transition-colors"
                }`}
              >
                Play 10s intro
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5 flex-1 min-w-[180px] w-full xl:w-auto">
            <span className="sr-only">Timeline Scrubber</span>
            <div className="relative h-6 flex-1 flex items-center min-w-[120px]">
              <input
                type="range"
                min={0}
                max={timeline.length}
                value={Math.min(playbackIndex, timeline.length)}
                onChange={(e) => {
                  setIsPlaying(false);
                  setPlaybackIndex(Number(e.target.value));
                }}
                aria-label="Replay timeline scrubber"
                className="peer absolute inset-0 z-10 w-full h-full opacity-0 cursor-pointer"
              />
              <div className="pointer-events-none w-full h-2 rounded-full bg-[var(--bg-recessed)] border border-[var(--border-hairline)] overflow-hidden peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--focus-ring)]">
                <div
                  className="crypt-meter__fill bg-gradient-to-r from-[var(--kiro-purple)] to-[#c49bff]"
                  style={{ transform: `scaleX(${progressRatio})` }}
                />
              </div>
            </div>
            <span className="text-parchment tabular-nums whitespace-nowrap shrink-0">
              Event {Math.min(playbackIndex, timeline.length)} of {timeline.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <div className="flex items-center gap-1" role="group" aria-label="Playback speed">
              {SPEED_OPTIONS.map((speed) => (
                <button
                  key={speed}
                  type="button"
                  data-testid={`replay-speed-${speed}x`}
                  aria-pressed={playbackSpeed === speed}
                  onClick={() => setPlaybackSpeed(speed)}
                  className={`crypt-btn-ghost crypt-btn-sm rounded-lg text-xs px-2 ${
                    reducedMotion ? "transition-none" : "transition-colors"
                  } ${
                    playbackSpeed === speed
                      ? "bg-[var(--kiro-purple-soft)] text-[var(--fg-bone)] border-[var(--kiro-purple)] font-semibold"
                      : "bg-[var(--bg-recessed)] text-ash border-[var(--border-hairline)] hover:text-bone"
                  }`}
                >
                  {speed}x
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1" role="group" aria-label="Replay pacing">
              {(["even", "real"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  data-testid={`replay-pacing-${option}`}
                  aria-pressed={pacing === option}
                  onClick={() => setPacing(option)}
                  className={`crypt-btn-ghost crypt-btn-sm rounded-lg text-xs px-2 ${
                    reducedMotion ? "transition-none" : "transition-colors"
                  } ${
                    pacing === option
                      ? "bg-[var(--kiro-purple-soft)] text-[var(--fg-bone)] border-[var(--kiro-purple)] font-semibold"
                      : "bg-[var(--bg-recessed)] text-ash border-[var(--border-hairline)] hover:text-bone"
                  }`}
                >
                  {option === "even" ? "Even" : "Real"}
                </button>
              ))}
            </div>

            <button
              type="button"
              data-testid="replay-jump-end"
              onClick={() => {
                setIsPlaying(false);
                setPlaybackIndex(timeline.length);
              }}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl font-mono"
            >
              Jump to End
            </button>
            <button
              type="button"
              data-testid="replay-reset"
              onClick={() => {
                setIsPlaying(false);
                setPlaybackIndex(0);
                setElapsedReplayMs(0);
              }}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl font-mono"
            >
              Reset
            </button>
          </div>
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div
        data-ui-element="replay-player"
        data-ui-state={uiState}
        data-ui-variant={uiVariant}
        className="space-y-5 font-mono pb-8"
      >
        {renderBanner()}
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
          <div
            data-testid="replay-loading"
            className="crypt-panel rounded-2xl p-6 text-ash text-sm flex items-center gap-3"
          >
            <span className="w-2 h-2 rounded-full bg-[var(--kiro-purple)] crypt-pulse" aria-hidden="true" />
            <span>Loading replay events...</span>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-ui-element="replay-player"
        data-ui-state={uiState}
        data-ui-variant={uiVariant}
        className="space-y-5 font-mono pb-8"
      >
        {renderBanner()}
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
          <div
            data-testid="replay-error"
            className="crypt-notice crypt-notice--fail rounded-2xl p-6 text-[var(--state-fail-fg)] text-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-center gap-3">
              <StateGlyph family="fail" variant="cross" />
              <span>{error}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={routes.history()}
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-ghost crypt-btn-sm rounded-xl"
              >
                Open History
              </Link>
              <Link
                href={routes.gate()}
                transitionTypes={["ritual-back"]}
                className="crypt-btn-ghost crypt-btn-sm rounded-xl"
              >
                Return to Gate
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (timeline.length === 0) {
    return (
      <div
        data-ui-element="replay-player"
        data-ui-state={uiState}
        data-ui-variant={uiVariant}
        className="space-y-5 font-mono pb-8"
      >
        {renderBanner()}
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
          <div
            data-testid="replay-empty"
            className="crypt-panel rounded-2xl p-10 text-ash text-sm text-center"
          >
            No events recorded for this run.
          </div>
        </div>
      </div>
    );
  }

  // Find the highest stored seq so the stopped-point label lands on the last
  // stored event even when the array is not in seq order.
  let lastActualEventSeq: number | null = null;
  for (const ev of events) {
    if (lastActualEventSeq === null || ev.seq > lastActualEventSeq) {
      lastActualEventSeq = ev.seq;
    }
  }

  // Render timeline items
  let prevEventTs: number | null = null;

  return (
    <div
      data-testid="replay-player"
      data-ui-element="replay-player"
      data-ui-state={uiState}
      data-ui-variant={uiVariant}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className="space-y-5 font-mono"
    >
      {renderBanner()}

      {stageEvents.length > 0 && (
        <section
          data-testid="replay-stage-panel"
          aria-label="Replay stage"
          className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8"
        >
          <ReplayStage
            events={stageEvents}
            cursor={stageCursor}
            onCursorChange={handleStageCursorChange}
            playing={isPlaying}
            onPlayingChange={setIsPlaying}
            pacing={pacing}
            onPacingChange={setPacing}
            speed={
              (playbackSpeed >= 4 ? 4 : playbackSpeed === 2 ? 2 : 1) as ReplaySpeed
            }
            onSpeedChange={(nextSpeed) => setPlaybackSpeed(nextSpeed)}
            introTrigger={introTrigger}
            hideTimeline
            hideEventPanel
          />
        </section>
      )}

      {/* Requirement 39.4: at last event, surface ended state and next step above the event log */}
      {isAtEnd ? (
        <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
          <div
            data-testid="replay-ended-state"
            className={`w-full crypt-panel-engraved rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-[var(--state-risen-border)] text-left ${
              reducedMotion ? "" : "crypt-enter"
            }`.trim()}
          >
            <div className="flex items-start sm:items-center gap-3.5">
              <SealBadge variant="check" size={36} />
              <div className="space-y-1">
                <div className="font-serif-ritual text-lg font-bold text-bone">
                  Run ended
                </div>
                <p className="text-xs text-ash">
                  All stored events for this run have been replayed. Inspect the verified patches, before/after checks, and final report next.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <Link
                href={`/runs/${encodeURIComponent(runId)}/relic`}
                data-testid="replay-reliquary-link"
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-primary px-4 py-2 text-xs rounded-xl whitespace-nowrap"
              >
                View Reliquary (patches &amp; report) →
              </Link>
              <button
                type="button"
                data-testid="replay-again-cta"
                onClick={() => {
                  // Keep keyboard focus inside the player: the transport deck's
                  // play/pause button is the natural landing spot after restart.
                  togglePlayBtnRef.current?.focus({ preventScroll: true });
                  setPlaybackIndex(0);
                  setElapsedReplayMs(0);
                  setIsPlaying(true);
                }}
                className="crypt-btn-ghost px-3.5 py-2 text-xs rounded-xl whitespace-nowrap"
              >
                Replay from start
              </button>
              <Link
                href={routes.history()}
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-ghost px-3.5 py-2 text-xs rounded-xl whitespace-nowrap"
              >
                Browse History
              </Link>
            </div>
          </div>
        </div>
      ) : null}

      <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8 pb-4">
        <div className="flex flex-col crypt-panel-engraved rounded-2xl bg-[var(--bg-glass)] p-4 overflow-hidden h-[380px] sm:h-[420px]">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--border-hairline)] shrink-0">
            <div className="flex items-center gap-3">
              <h2 className="text-xs uppercase tracking-wider text-[var(--fg-ash)]">
                Event log
              </h2>
              <span
                data-testid="replay-event-count"
                className="text-xs text-ash tabular-nums"
              >
                {stageCursor} / {stageEvents.length}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs uppercase tracking-wider text-dust">
                  Chapters:
                </span>
                {chapterMarkers.map((marker) => (
                  <button
                    key={marker.label}
                    type="button"
                    onClick={() => {
                      setIsPlaying(false);
                      setPlaybackIndex(marker.index);
                    }}
                    className={`crypt-btn-ghost crypt-btn-sm rounded-lg text-xs border border-[var(--border-hairline)] bg-[var(--bg-recessed)] text-ash hover:text-[var(--fg-bone)] hover:border-[var(--kiro-purple)] ${
                      reducedMotion ? "transition-none" : "transition-colors"
                    }`}
                  >
                    {marker.label}
                  </button>
                ))}
              </div>
              <div
                data-testid="replay-shortcut-hints"
                className="hidden md:flex items-center gap-1.5 text-xs text-dust"
              >
                {shortcutsDisabled ? (
                  <span>Shortcuts disabled</span>
                ) : (
                  <>
                    <span className="crypt-kbd">Space</span>
                    <span>play</span>
                    <span className="crypt-kbd">←/→</span>
                    <span>step</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="relative flex-1 min-h-0">
            <div
              ref={eventLogRef}
              data-testid="replay-event-log"
              className="h-full overflow-y-auto space-y-2.5 pt-2.5 pb-8 pr-1"
            >
              {visibleItems.map((item, idx) => {
          if (item.type === "gap") {
            const isCurrentGapCursor = idx === visibleItems.length - 1;
            const gapLabel =
              item.fromSeq === item.toSeq
                ? `seq ${item.fromSeq}`
                : `seq ${item.fromSeq} to ${item.toSeq}`;
            return (
              <div
                key={`gap-${item.fromSeq}-${item.toSeq}-${idx}`}
                ref={isCurrentGapCursor ? activeCursorRowRef : undefined}
                data-testid="replay-gap"
                className="crypt-notice crypt-notice--wait p-3.5 rounded-xl border-dashed text-[var(--state-wait-fg)] text-xs font-mono flex items-center gap-2"
              >
                <span aria-hidden="true">[!]</span>
                <span>Gap: missing event {gapLabel}</span>
              </div>
            );
          }

          const ev = item.event;
          const isCurrentCursor = idx === visibleItems.length - 1;
          // Requirement 33.9: label every shortened wait
          const isShortenedWait =
            prevEventTs !== null && ev.ts - prevEventTs > 2000;
          prevEventTs = ev.ts;

          // Requirement 33.8: show "Redacted by the owner" at admin.redaction
          const isRedaction = ev.kind === "admin.redaction";

          // Requirement 39.5: for killed run, label last stored event as stopped point
          const isLastEventAndKilled = isKilled && ev.seq === lastActualEventSeq;

          return (
            <div
              key={`event-${ev.seq}`}
              ref={isCurrentCursor ? activeCursorRowRef : undefined}
              data-testid={`replay-event-${ev.seq}`}
              data-cursor={isCurrentCursor ? "true" : "false"}
              onClick={(e) => {
                const target = e.target as HTMLElement | null;
                if (
                  target &&
                  typeof target.closest === "function" &&
                  target.closest("details, summary, pre, button, a")
                ) {
                  return;
                }
                handleSeekToEventSeq(ev.seq);
              }}
              className={`crypt-panel rounded-2xl p-4 sm:p-5 text-xs space-y-2.5 hover:border-[var(--border-engraved)] overflow-hidden cursor-pointer ${
                isCurrentCursor
                  ? "is-cursor border-[var(--candle-flame)] bg-[var(--bg-slab-hover)]"
                  : ""
              } ${
                reducedMotion ? "transition-none" : "crypt-card-interactive transition-colors"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="event-seq"
                    className="font-bold text-ash tabular-nums"
                  >
                    #{ev.seq}
                  </span>
                  <span
                    data-testid="event-kind"
                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md font-semibold border ${getEventKindBadgeClass(ev.kind)}`}
                  >
                    <span aria-hidden="true">{getEventKindIcon(ev.kind)}</span>
                    <span>{ev.kind}</span>
                  </span>
                  <span
                    data-testid="event-actor"
                    className="text-ash font-mono"
                  >
                    actor: {ev.actor}
                  </span>
                  {ev.taskId ? (
                    <span className="crypt-well rounded-md px-2 py-0.5 text-dust font-mono">
                      task: {ev.taskId}
                    </span>
                  ) : null}
                  {isShortenedWait ? (
                    <span
                      data-testid="shortened-wait-label"
                      className="px-2.5 py-0.5 rounded-md text-xs bg-amber-950/40 text-[var(--state-wait-fg)] border border-[var(--arcane-amber-border)]"
                    >
                      <span aria-hidden="true">[⏱] </span>
                      Shortened wait (time between events was compressed)
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid={`event-jump-${ev.seq}`}
                    aria-label={`${isCurrentCursor ? "At cursor" : "Jump here"} — event ${ev.seq}`}
                    aria-current={isCurrentCursor ? "step" : undefined}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSeekToEventSeq(ev.seq);
                    }}
                    className={`px-2 py-0.5 rounded-md text-xs border cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] ${
                      isCurrentCursor
                        ? "border-[var(--candle-flame)] bg-[rgba(255,179,71,0.14)] text-[var(--fg-bone)] font-semibold"
                        : "border-[var(--border-hairline)] bg-[var(--bg-recessed)] text-ash hover:text-bone hover:border-[var(--border-engraved)]"
                    } ${reducedMotion ? "transition-none" : "transition-colors"}`}
                  >
                    {isCurrentCursor ? "At cursor" : "Jump here"}
                  </button>
                  <div className="text-dust text-xs tabular-nums">
                    {formatTimestamp(ev.ts)}
                  </div>
                </div>
              </div>

              {isRedaction ? (
                <div
                  data-testid="redaction-label"
                  className="crypt-well rounded-xl p-3 text-ash italic border-[var(--border-engraved)]"
                >
                  Redacted by the owner
                </div>
              ) : (
                <>
                  <p
                    data-testid="event-summary"
                    className="text-sm text-bone leading-snug break-words"
                  >
                    {summarizeEvent(ev)}
                  </p>
                  <details data-testid="event-raw">
                    <summary className="cursor-pointer select-none w-fit text-xs text-dust hover:text-ash">
                      Raw event
                    </summary>
                    <div className="overflow-x-auto mt-2">
                      <pre
                        tabIndex={0}
                        aria-label={`Raw event payload for seq ${ev.seq}`}
                        className="crypt-well rounded-xl font-mono text-xs whitespace-pre-wrap break-all text-parchment p-3.5"
                      >
                        {JSON.stringify(ev.data, null, 2)}
                      </pre>
                    </div>
                  </details>
                </>
              )}

              {isLastEventAndKilled ? (
                <div
                  data-testid="run-stopped-label"
                  className="crypt-notice crypt-notice--fail p-3 rounded-xl text-[var(--state-fail-fg)] text-xs font-semibold"
                >
                  <span aria-hidden="true">[✕] </span>
                  Point where the run was stopped
                </div>
              ) : null}
            </div>
          );
                })}
            </div>
            <div
              aria-hidden="true"
              data-testid="replay-log-fade"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-[var(--bg-slab)] to-transparent"
            />
          </div>
        </div>
      </div>

      {renderTransportBar()}
    </div>
  );
}

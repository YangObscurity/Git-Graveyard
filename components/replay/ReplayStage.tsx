"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildChannelGraphAt,
  buildCryptMapAt,
  createCryptMapIndex,
  pulseForAt,
} from "@/lib/ui/crypt-map-model";
import {
  nextDelayMs,
  type ReplayPacing,
  type ReplaySpeed,
} from "@/lib/ui/replay-clock";
import { CryptMap } from "@/components/crypt-map/CryptMap";
import { ChannelGraph } from "@/components/channels/ChannelGraph";
import { Roster } from "@/components/roster/Roster";
import { isReducedMotionPreferred } from "@/components/ReplayPlayer";
import { Timeline } from "./Timeline";
import { EventPanel } from "./EventPanel";

export interface ReplayStageProps {
  events: readonly unknown[];
  live?: boolean;
  autoplayIntro?: boolean;
  introTrigger?: number;
  initialCursor?: number;
  reducedMotion?: boolean;
  defaultHoveredSkeletonId?: string | null;
  defaultPinnedSkeletonId?: string | null;
  defaultRosterOpen?: boolean;
  className?: string;
  /**
   * Optional controlled cursor. When set, the stage shows this position and
   * reports every move through onCursorChange instead of keeping its own.
   */
  cursor?: number;
  onCursorChange?: (nextCursor: number) => void;
  /**
   * Optional controlled playback state so a parent player (ReplayPlayer)
   * owns play/pause cleanly without dual timers fighting over the cursor.
   */
  playing?: boolean;
  onPlayingChange?: (nextPlaying: boolean) => void;
  /**
   * Optional controlled "following live" flag. When provided the parent owns the
   * follow state, so the stage never yanks a controlled cursor to `total` on its
   * own as new events stream in.
   */
  isFollowingLive?: boolean;
  onIsFollowingLiveChange?: (next: boolean) => void;
  /**
   * Optional controlled pacing and speed so Timeline controls stay wired to
   * parent playback timers (e.g., ReplayPlayer).
   */
  pacing?: ReplayPacing;
  onPacingChange?: (nextPacing: ReplayPacing) => void;
  speed?: ReplaySpeed;
  onSpeedChange?: (nextSpeed: ReplaySpeed) => void;
  /**
   * When true, the internal <Timeline /> deck is not rendered here. A parent
   * (e.g. LegionDashboard / ReplayPlayer) owns the single timeline instead so
   * the page never shows a redundant second transport deck.
   */
  hideTimeline?: boolean;
  /** When true, the internal <EventPanel /> is not rendered. */
  hideEventPanel?: boolean;
  /**
   * Optional slot rendered immediately after the CryptMap & ChannelGraph panes,
   * before <Timeline /> / <EventPanel /> / <Roster />. Used to lift the
   * interactive workspace directly below the maps.
   */
  afterPanesSlot?: React.ReactNode;
}

const INTRO_DURATION_MS = 10_000;
const PULSE_DURATION_MS = 450;
const WORKING_FLASH_MS = 480;
const MERGE_DRAW_MS = 700;

/** Effective focus prefers transient hover over persistent click-to-pin focus. */
export function resolveFocusedSkeletonId(
  hoveredSkeletonId: string | null,
  pinnedSkeletonId: string | null
): string | null {
  return hoveredSkeletonId ?? pinnedSkeletonId;
}

/** Toggles click-to-pin focus: clicking the already-pinned id unpins it. */
export function togglePinnedSkeletonId(
  currentPinned: string | null,
  clickedId: string | null
): string | null {
  if (!clickedId) return currentPinned;
  return currentPinned === clickedId ? null : clickedId;
}

export function ReplayStage({
  events,
  live = false,
  autoplayIntro = false,
  introTrigger = 0,
  initialCursor,
  reducedMotion: reducedMotionOverride,
  defaultHoveredSkeletonId = null,
  defaultPinnedSkeletonId = null,
  defaultRosterOpen = false,
  className = "",
  cursor: controlledCursor,
  onCursorChange,
  playing: controlledPlaying,
  onPlayingChange,
  isFollowingLive: controlledIsFollowingLive,
  onIsFollowingLiveChange,
  pacing: controlledPacing,
  onPacingChange,
  speed: controlledSpeed,
  onSpeedChange,
  hideTimeline = false,
  hideEventPanel = false,
  afterPanesSlot,
}: ReplayStageProps) {
  const total = events.length;
  const resolvedInitialCursor =
    typeof initialCursor === "number"
      ? Math.max(0, Math.min(total, Math.floor(initialCursor)))
      : autoplayIntro
      ? 0
      : total;

  const [internalCursor, setInternalCursor] = useState<number>(resolvedInitialCursor);
  const isControlled = typeof controlledCursor === "number";
  const cursor = isControlled
    ? Math.max(0, Math.min(total, Math.floor(controlledCursor as number)))
    : internalCursor;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const onCursorChangeRef = useRef(onCursorChange);
  onCursorChangeRef.current = onCursorChange;
  const setCursor = useCallback(
    (next: number | ((prev: number) => number)) => {
      const value =
        typeof next === "function" ? (next as (prev: number) => number)(cursorRef.current) : next;
      cursorRef.current = value;
      setInternalCursor(value);
      onCursorChangeRef.current?.(value);
    },
    []
  );
  const [internalPlaying, setInternalPlaying] = useState<boolean>(
    autoplayIntro && total > 0
  );
  const isPlayingControlled = typeof controlledPlaying === "boolean";
  const [introActive, setIntroActive] = useState<boolean>(
    autoplayIntro && total > 0
  );
  // While intro is active or when uncontrolled, stage runs its own timer; when
  // controlled by a parent player outside intro, playing mirrors the parent.
  const playing = isPlayingControlled
    ? Boolean(controlledPlaying) || introActive
    : internalPlaying;
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const setPlaying = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const value =
        typeof next === "function"
          ? (next as (prev: boolean) => boolean)(playingRef.current)
          : next;
      playingRef.current = value;
      setInternalPlaying(value);
      onPlayingChangeRef.current?.(value);
    },
    []
  );
  const [internalPacing, setInternalPacing] = useState<ReplayPacing>("even");
  const isPacingControlled = controlledPacing !== undefined;
  const pacing: ReplayPacing = isPacingControlled
    ? (controlledPacing as ReplayPacing)
    : internalPacing;
  const onPacingChangeRef = useRef(onPacingChange);
  onPacingChangeRef.current = onPacingChange;
  const setPacing = useCallback((next: ReplayPacing) => {
    setInternalPacing(next);
    onPacingChangeRef.current?.(next);
  }, []);

  const [internalSpeed, setInternalSpeed] = useState<ReplaySpeed>(
    autoplayIntro ? 2 : 1
  );
  const isSpeedControlled = controlledSpeed !== undefined;
  const speed: ReplaySpeed = isSpeedControlled
    ? (controlledSpeed as ReplaySpeed)
    : internalSpeed;
  const speedRef = useRef<ReplaySpeed>(speed);
  speedRef.current = speed;
  const preIntroSpeedRef = useRef<ReplaySpeed | null>(null);
  const onSpeedChangeRef = useRef(onSpeedChange);
  onSpeedChangeRef.current = onSpeedChange;
  const setSpeed = useCallback((next: ReplaySpeed) => {
    speedRef.current = next;
    setInternalSpeed(next);
    onSpeedChangeRef.current?.(next);
  }, []);

  const restorePreIntroSpeed = useCallback(() => {
    if (preIntroSpeedRef.current !== null) {
      const saved = preIntroSpeedRef.current;
      preIntroSpeedRef.current = null;
      setSpeed(saved);
    }
  }, [setSpeed]);
  const [internalIsFollowingLive, setInternalIsFollowingLive] = useState<boolean>(
    Boolean(live && !autoplayIntro && initialCursor === undefined)
  );
  const isFollowingLive =
    controlledIsFollowingLive !== undefined
      ? controlledIsFollowingLive
      : internalIsFollowingLive;
  const onIsFollowingLiveChangeRef = useRef(onIsFollowingLiveChange);
  onIsFollowingLiveChangeRef.current = onIsFollowingLiveChange;
  const setIsFollowingLive = useCallback((next: boolean) => {
    setInternalIsFollowingLive(next);
    onIsFollowingLiveChangeRef.current?.(next);
  }, []);
  const consumedIntroTriggerRef = useRef<number>(0);
  const [hoveredSkeletonId, setHoveredSkeletonId] = useState<string | null>(
    defaultHoveredSkeletonId
  );
  const [pinnedSkeletonId, setPinnedSkeletonId] = useState<string | null>(
    defaultPinnedSkeletonId
  );
  const [detectedReducedMotion, setDetectedReducedMotion] =
    useState<boolean>(false);

  // Visual step feedback state (disabled when reducedMotion is true)
  const [pulseKey, setPulseKey] = useState<number>(0);
  const [brieflyWorkingId, setBrieflyWorkingId] = useState<string | null>(null);
  const [recentlyMergedPlotIds, setRecentlyMergedPlotIds] = useState<
    Set<string>
  >(() => new Set());
  const [altarBumpKey, setAltarBumpKey] = useState<number>(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const clearPinBtnRef = useRef<HTMLButtonElement | null>(null);
  // Which panel asked for the current "owner" pin. The Needs-you marker in the
  // CryptMap can vanish as the cursor moves, but the ChannelGraph "You" node is
  // always mounted, so each source is revalidated against its own model.
  const ownerPinSourceRef = useRef<
    "crypt-map" | "channel-graph" | "default" | null
  >(defaultPinnedSkeletonId === "owner" ? "default" : null);
  const prevCursorRef = useRef<number>(resolvedInitialCursor);
  const prevEventsLengthRef = useRef<number>(total);
  const prevMergedIdsRef = useRef<Set<string> | null>(null);
  const prevMergedCountRef = useRef<number | null>(null);

  useEffect(() => {
    if (reducedMotionOverride !== undefined) return;
    const syncMotion = () => {
      setDetectedReducedMotion(isReducedMotionPreferred());
    };
    syncMotion();
    if (typeof window === "undefined" || typeof document === "undefined") return;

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
  }, [reducedMotionOverride]);

  const reducedMotion = reducedMotionOverride ?? detectedReducedMotion;
  const focusedSkeletonId = resolveFocusedSkeletonId(
    hoveredSkeletonId,
    pinnedSkeletonId
  );

  const pinWithSource = useCallback(
    (skeletonId: string | null, source: "crypt-map" | "channel-graph") => {
      setPinnedSkeletonId((prev) => {
        const next = togglePinnedSkeletonId(prev, skeletonId);
        // Record the panel that raised an "owner" pin; any other transition
        // (unpin, or pinning a non-owner) clears the recorded source.
        ownerPinSourceRef.current = next === "owner" ? source : null;
        return next;
      });
    },
    []
  );

  const handlePinSkeleton = useCallback((skeletonId: string | null) => {
    setPinnedSkeletonId((prev) => {
      const next = togglePinnedSkeletonId(prev, skeletonId);
      ownerPinSourceRef.current = next === "owner" ? "default" : null;
      return next;
    });
  }, []);

  const handleCryptMapPin = useCallback(
    (skeletonId: string | null) => pinWithSource(skeletonId, "crypt-map"),
    [pinWithSource]
  );

  const handleChannelGraphPin = useCallback(
    (skeletonId: string | null) => pinWithSource(skeletonId, "channel-graph"),
    [pinWithSource]
  );

  // Clearing a pin unmounts the Clear-pin button; if it or a child held focus,
  // move focus to the stage container so focus is never dropped to <body>.
  const clearPinPreservingFocus = useCallback(() => {
    ownerPinSourceRef.current = null;
    const clearBtn = clearPinBtnRef.current;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const focusWasOnClearBtn =
      !!clearBtn &&
      !!active &&
      (active === clearBtn ||
        (typeof clearBtn.contains === "function" && clearBtn.contains(active)));
    setPinnedSkeletonId(null);
    if (focusWasOnClearBtn) {
      stageRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (pinnedSkeletonId === null || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (
        typeof document !== "undefined" &&
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }
      clearPinPreservingFocus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pinnedSkeletonId, clearPinPreservingFocus]);

  const index = useMemo(() => createCryptMapIndex(events), [events]);

  const cryptMap = useMemo(
    () => buildCryptMapAt(index, cursor),
    [index, cursor]
  );
  const channelGraph = useMemo(
    () => buildChannelGraphAt(index, cursor),
    [index, cursor]
  );
  const currentPulse = useMemo(
    () => pulseForAt(index, cursor),
    [index, cursor]
  );

  // Clear a pinned focus if the cursor moves to a point (or events are replaced
  // with a model) where that resident does not exist, so backward scrubbing or
  // stream replacement never dims every visible node.
  const pinCursorRef = useRef<number>(cursor);
  const pinIndexRef = useRef(index);
  useEffect(() => {
    const prevCursor = pinCursorRef.current;
    const prevIndex = pinIndexRef.current;
    pinCursorRef.current = cursor;
    pinIndexRef.current = index;
    // The owner pin is validated before the no-op guard so an initial mount with
    // defaultPinnedSkeletonId="owner" is checked immediately (not only after a
    // cursor move). The CryptMap Needs-you marker vanishes as the cursor moves,
    // but the ChannelGraph "You" node is always mounted; revalidate against the
    // panel that actually raised the pin.
    if (pinnedSkeletonId === "owner") {
      if (ownerPinSourceRef.current === "channel-graph") {
        if (channelGraph.nodes.some((n) => n.id === "owner")) return;
      } else {
        const ownerStillAnchored = cryptMap.edges.some(
          (e) => e.kind === "waiting" || e.from === "owner" || e.to === "owner"
        );
        if (ownerStillAnchored) return;
      }
      clearPinPreservingFocus();
      return;
    }
    if ((prevCursor === cursor && prevIndex === index) || pinnedSkeletonId === null) {
      return;
    }
    // The Altar is always mounted, so a "necromancer" pin stays valid. The
    // Needs-you marker is not: keep an "owner" pin only while a waiting or owner
    // edge still anchors it, otherwise clear it so the pin never dangles.
    if (pinnedSkeletonId === "necromancer") return;
    const stillInRoster = [
      ...cryptMap.roster.groups.active,
      ...cryptMap.roster.groups.needsYou,
      ...cryptMap.roster.groups.stalled,
      ...cryptMap.roster.groups.standingBy,
      ...cryptMap.roster.groups.retired,
    ].some((r) => r.id === pinnedSkeletonId || r.skeletonId === pinnedSkeletonId);
    const stillInChannels = channelGraph.nodes.some((n) => n.id === pinnedSkeletonId);
    if (!stillInRoster && !stillInChannels) {
      clearPinPreservingFocus();
    }
  }, [
    cursor,
    index,
    pinnedSkeletonId,
    cryptMap.edges,
    cryptMap.roster.groups,
    channelGraph.nodes,
    clearPinPreservingFocus,
  ]);

  // Reset cursor bounds if events array shrinks/replaces
  useEffect(() => {
    if (total === 0) {
      setCursor(0);
      setPlaying(false);
      setIntroActive(false);
      prevEventsLengthRef.current = 0;
      return;
    }

    if (!isControlled && isFollowingLive && total > prevEventsLengthRef.current) {
      setCursor(total);
    } else if (cursor > total) {
      setCursor(total);
    }
    prevEventsLengthRef.current = total;
  }, [total, isControlled, isFollowingLive, cursor]);

  // Trigger intro once per distinct positive introTrigger value (waiting until events exist)
  useEffect(() => {
    if (
      introTrigger <= 0 ||
      total === 0 ||
      consumedIntroTriggerRef.current === introTrigger
    ) {
      return;
    }
    consumedIntroTriggerRef.current = introTrigger;
    setIsFollowingLive(false);
    setCursor(0);
    if (preIntroSpeedRef.current === null) {
      preIntroSpeedRef.current = speedRef.current;
    }
    setSpeed(2);
    setIntroActive(true);
    setInternalPlaying(true);
    onPlayingChangeRef.current?.(false);
  }, [introTrigger, total, setCursor, setSpeed]);

  const stopIntro = useCallback(() => {
    setIntroActive((wasIntro) => {
      if (wasIntro) {
        setInternalPlaying(false);
        restorePreIntroSpeed();
      }
      return false;
    });
  }, [restorePreIntroSpeed]);

  // Cancel intro automatically if parent starts playback so two timers never race
  useEffect(() => {
    if (controlledPlaying === true && introActive) {
      setIntroActive(false);
      setInternalPlaying(false);
      restorePreIntroSpeed();
    }
  }, [controlledPlaying, introActive, restorePreIntroSpeed]);

  // Intro 10-second timer + cancel on any pointer / key / wheel input
  useEffect(() => {
    if (!introActive) return;

    const timer = setTimeout(() => {
      setIntroActive(false);
      setInternalPlaying(false);
      restorePreIntroSpeed();
    }, INTRO_DURATION_MS);

    let armed = false;
    const armId = requestAnimationFrame(() => {
      armed = true;
    });

    const onInput = () => {
      if (!armed) return;
      setIntroActive(false);
      setInternalPlaying(false);
      restorePreIntroSpeed();
    };

    window.addEventListener("pointerdown", onInput, { capture: true });
    window.addEventListener("keydown", onInput, { capture: true });
    window.addEventListener("wheel", onInput, { capture: true, passive: true });

    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(armId);
      window.removeEventListener("pointerdown", onInput, { capture: true });
      window.removeEventListener("keydown", onInput, { capture: true });
      window.removeEventListener("wheel", onInput, { capture: true });
    };
  }, [introActive, restorePreIntroSpeed]);

  // Playback timer driven by replay-clock nextDelayMs.
  // When parent owns playback (isPlayingControlled && !introActive), parent drives the cursor.
  const stageDrivesTimer = introActive || (!isPlayingControlled && internalPlaying);
  useEffect(() => {
    if (!stageDrivesTimer) return;
    if (cursor >= total) {
      setInternalPlaying(false);
      if (introActive) {
        setIntroActive(false);
        restorePreIntroSpeed();
      }
      if (!isPlayingControlled) {
        onPlayingChangeRef.current?.(false);
      }
      return;
    }

    const delay = Math.max(
      16,
      nextDelayMs(events, cursor, { pacing, speed })
    );
    const timer = setTimeout(() => {
      setCursor((prev) => Math.min(total, prev + 1));
    }, delay);

    return () => clearTimeout(timer);
  }, [
    stageDrivesTimer,
    introActive,
    isPlayingControlled,
    cursor,
    total,
    events,
    pacing,
    speed,
    setCursor,
    restorePreIntroSpeed,
  ]);

  // Step pulse + brief working target + merge draw/bump (skipped under reducedMotion)
  useEffect(() => {
    const mergedPlotIdsNow = new Set(
      cryptMap.plots
        .filter((p) => p.kind === "task" && p.status === "merged")
        .map((p) => p.id)
    );

    if (reducedMotion) {
      prevCursorRef.current = cursor;
      prevMergedIdsRef.current = mergedPlotIdsNow;
      prevMergedCountRef.current = cryptMap.altar.mergedTasks;
      setPulseKey(0);
      setBrieflyWorkingId(null);
      setRecentlyMergedPlotIds(new Set());
      return;
    }

    const prevCursor = prevCursorRef.current;
    prevCursorRef.current = cursor;

    const cleanups: Array<() => void> = [];

    if (cursor !== prevCursor && currentPulse) {
      setPulseKey((k) => k + 1);
      const targetId = currentPulse.crypt.residentId ?? currentPulse.to;
      if (targetId && targetId !== "owner" && targetId !== "altar") {
        const startWorking = setTimeout(() => {
          setBrieflyWorkingId(targetId);
        }, PULSE_DURATION_MS);
        const stopWorking = setTimeout(() => {
          setBrieflyWorkingId((cur) => (cur === targetId ? null : cur));
        }, PULSE_DURATION_MS + WORKING_FLASH_MS);
        cleanups.push(() => {
          clearTimeout(startWorking);
          clearTimeout(stopWorking);
          setBrieflyWorkingId((cur) => (cur === targetId ? null : cur));
        });
      }
    } else if (cursor !== prevCursor) {
      setBrieflyWorkingId(null);
    }

    const prevMergedIds = prevMergedIdsRef.current;
    const prevMergedCount = prevMergedCountRef.current;
    prevMergedIdsRef.current = mergedPlotIdsNow;
    prevMergedCountRef.current = cryptMap.altar.mergedTasks;

    if (prevMergedIds !== null && prevMergedCount !== null && cursor > prevCursor) {
      const newlyMerged: string[] = [];
      for (const id of mergedPlotIdsNow) {
        if (!prevMergedIds.has(id)) newlyMerged.push(id);
      }
      if (newlyMerged.length > 0) {
        setRecentlyMergedPlotIds(new Set(newlyMerged));
        const clearDraw = setTimeout(() => {
          setRecentlyMergedPlotIds(new Set());
        }, MERGE_DRAW_MS);
        cleanups.push(() => {
          clearTimeout(clearDraw);
          setRecentlyMergedPlotIds(new Set());
        });
      }
      if (cryptMap.altar.mergedTasks > prevMergedCount) {
        setAltarBumpKey((k) => k + 1);
      }
    } else if (cursor !== prevCursor) {
      setRecentlyMergedPlotIds(new Set());
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, [cursor, currentPulse, cryptMap.plots, cryptMap.altar.mergedTasks, reducedMotion]);

  const handleCursorChange = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(total, Math.floor(next)));
      setIntroActive(false);
      setPlaying(false);
      setCursor(clamped);
      if (clamped < total) {
        setIsFollowingLive(false);
      }
    },
    [total, setCursor, setPlaying]
  );

  const handleTogglePlay = useCallback(() => {
    setIsFollowingLive(false);
    if (introActive) {
      setIntroActive(false);
      setInternalPlaying(false);
      onPlayingChangeRef.current?.(false);
      return;
    }
    const nextPlaying = !playingRef.current;
    if (nextPlaying && cursor >= total && total > 0) {
      setCursor(0);
    }
    setPlaying(nextPlaying);
  }, [introActive, cursor, total, setCursor, setPlaying]);

  const handleJumpLive = useCallback(() => {
    setIntroActive(false);
    setPlaying(false);
    setIsFollowingLive(true);
    setCursor(total);
  }, [total]);

  const rosterCount =
    cryptMap.roster.groups.active.length +
    cryptMap.roster.groups.needsYou.length +
    cryptMap.roster.groups.stalled.length +
    cryptMap.roster.groups.standingBy.length +
    cryptMap.roster.groups.retired.length;
  void rosterCount;
  void defaultRosterOpen;

  const pinIndicatorSlot = pinnedSkeletonId ? (
    <div
      data-testid="replay-stage-pin-indicator"
      className={`flex flex-wrap items-center gap-2 text-xs font-mono min-w-0 max-w-full ${
        reducedMotion ? "" : "crypt-enter"
      }`.trim()}
    >
      <span
        title={`Pinned: ${pinnedSkeletonId}`}
        className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-[var(--state-wait-fg)] min-w-0 max-w-full sm:max-w-[180px] truncate"
      >
        Pinned: {pinnedSkeletonId}
      </span>
      <button
        type="button"
        ref={clearPinBtnRef}
        data-testid="replay-stage-clear-pin"
        onClick={() => {
          setPinnedSkeletonId(null);
          stageRef.current?.focus();
        }}
        className="crypt-btn-ghost crypt-btn-sm rounded-md py-0.5 leading-tight whitespace-nowrap"
      >
        Clear pin (Esc)
      </button>
    </div>
  ) : null;

  return (
    <div
      ref={stageRef}
      tabIndex={-1}
      data-testid="replay-stage"
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-intro-active={introActive ? "true" : "false"}
      data-pinned-skeleton={pinnedSkeletonId ?? ""}
      className={`space-y-6 ${className}`.trim()}
    >
      <div className="replay-stage-grid replay-stage-grid--with-roster">
        <div className="space-y-6 min-w-0">
          <div
            data-testid="replay-stage-panes"
            className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch lg:h-[560px] 2xl:h-[640px]"
          >
            <div className="lg:col-span-7 min-w-0 min-h-0 h-full">
              <CryptMap
                map={cryptMap}
                pulse={currentPulse}
                pulseKey={pulseKey}
                hoveredSkeletonId={focusedSkeletonId}
                pinnedSkeletonId={pinnedSkeletonId}
                onHoverSkeleton={setHoveredSkeletonId}
                onPinSkeleton={handleCryptMapPin}
                reducedMotion={reducedMotion}
                brieflyWorkingId={brieflyWorkingId}
                recentlyMergedPlotIds={recentlyMergedPlotIds}
                altarBumpKey={altarBumpKey}
                headerPinSlot={pinIndicatorSlot}
                showPinHint={!pinnedSkeletonId}
                introNotice={
                  introActive ? "Intro preview running at 2x (any input stops)" : null
                }
              />
            </div>

            <div className="lg:col-span-5 min-w-0 min-h-0 h-full">
              <ChannelGraph
                graph={channelGraph}
                pulse={currentPulse}
                pulseKey={pulseKey}
                hoveredSkeletonId={focusedSkeletonId}
                pinnedSkeletonId={pinnedSkeletonId}
                onHoverSkeleton={setHoveredSkeletonId}
                onPinSkeleton={handleChannelGraphPin}
                reducedMotion={reducedMotion}
              />
            </div>
          </div>

          {afterPanesSlot}

          {!hideTimeline && (
            <Timeline
              events={events}
              cursor={cursor}
              onCursorChange={handleCursorChange}
              playing={playing}
              onTogglePlay={handleTogglePlay}
              pacing={pacing}
              onPacingChange={setPacing}
              speed={speed}
              onSpeedChange={setSpeed}
              live={live}
              isFollowingLive={isFollowingLive}
              onJumpLive={handleJumpLive}
              onUserInteract={stopIntro}
              reducedMotion={reducedMotion}
              className="sticky bottom-2 z-20 xl:static"
            />
          )}

          {!hideEventPanel && (
            <EventPanel
              current={cryptMap.current}
              reducedMotion={reducedMotion}
            />
          )}
        </div>

        {/* The Roster is a full-width row below the stage so it never squeezes
            the Crypt map and Channels. */}
        <div>
          <Roster
            roster={cryptMap.roster}
            hoveredSkeletonId={focusedSkeletonId}
            pinnedSkeletonId={pinnedSkeletonId}
            onHoverSkeleton={setHoveredSkeletonId}
            onPinSkeleton={handlePinSkeleton}
            reducedMotion={reducedMotion}
          />
        </div>
      </div>
    </div>
  );
}

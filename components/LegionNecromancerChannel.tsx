"use client";

import React, { useEffect, useRef, useState } from "react";
import { Mascot } from "./ui/Mascot";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { GlossedTerm } from "@/components/GlossedTerm";

export type ChannelFilter = "all" | "decisions" | "asks" | "approvals" | "messages";

export interface ChannelEntry {
  id: string;
  seq: number;
  ts: number;
  kind: string;
  type: "decision" | "ask" | "approval" | "message";
  title?: string;
  text: string;
  actor?: string;
  skeletonId?: string;
  refs?: string[];
  options?: string[];
  answered?: boolean;
  /** Task a verdict or approval refers to, when the event recorded one. */
  taskId?: string;
}

export interface LegionNecromancerChannelProps {
  entries: ChannelEntry[];
  initialFilter?: ChannelFilter;
  /** The run has concluded: empty states must not say "yet". */
  runDone?: boolean;
  /** Optional baseline seq from parent snapshot; null disables enter animations. */
  baselineSeq?: number | null;
}

/** Returns true when a channel entry arrived after the initial snapshot seq. */
export function isNewlyAppendedChannelEntry(
  entrySeq: number,
  mountLastSeq: number | null
): boolean {
  return mountLastSeq !== null && entrySeq > mountLastSeq;
}

/** Computes whether the channel list has more content below and whether the viewport is pinned to the bottom. */
export function computeChannelScrollState(metrics: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): { canScrollDown: boolean; isNearBottom: boolean } {
  const remaining = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return {
    canScrollDown: remaining > 8,
    isNearBottom: remaining <= 24,
  };
}

export function LegionNecromancerChannel({
  entries,
  initialFilter = "all",
  runDone = false,
  baselineSeq,
}: LegionNecromancerChannelProps) {
  const [activeFilter, setActiveFilter] = useState<ChannelFilter>(initialFilter);
  const [canScrollDown, setCanScrollDown] = useState<boolean>(false);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef<boolean>(true);
  const mountMaxSeqRef = useRef<number | null>(
    entries.length > 0 ? Math.max(...entries.map((e) => e.seq)) : 0
  );
  const seenSeqsRef = useRef<Set<number>>(new Set());
  const effectiveBaselineSeq =
    baselineSeq !== undefined ? baselineSeq : mountMaxSeqRef.current;

  useEffect(() => {
    for (const entry of entries) {
      seenSeqsRef.current.add(entry.seq);
    }
  }, [entries, activeFilter]);

  const filteredEntries = entries.filter((entry) => {
    if (activeFilter === "all") return true;
    if (activeFilter === "decisions") return entry.type === "decision";
    if (activeFilter === "asks") return entry.type === "ask";
    if (activeFilter === "approvals") {
      return entry.type === "approval" || entry.kind === "pact.approved";
    }
    if (activeFilter === "messages") return entry.type === "message";
    return true;
  });

  const prevCountRef = useRef<number>(filteredEntries.length);
  const prevFilterRef = useRef<ChannelFilter>(activeFilter);
  const mountedRef = useRef<boolean>(false);

  const syncScrollIndicators = () => {
    const el = listRef.current;
    if (!el) return;
    const state = computeChannelScrollState({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
    });
    setCanScrollDown(state.canScrollDown);
    isAtBottomRef.current = state.isNearBottom;
    if (state.isNearBottom) {
      setUnreadCount(0);
    }
  };

  useEffect(() => {
    const el = listRef.current;
    const filterChanged = prevFilterRef.current !== activeFilter;
    const prevCount = prevCountRef.current;
    prevFilterRef.current = activeFilter;
    prevCountRef.current = filteredEntries.length;

    if (!el) return;

    if (!mountedRef.current || filterChanged) {
      mountedRef.current = true;
      isAtBottomRef.current = true;
      setUnreadCount(0);
      el.scrollTop = el.scrollHeight;
      syncScrollIndicators();
      return;
    }

    const delta = filteredEntries.length - prevCount;
    if (delta > 0) {
      if (isAtBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        setUnreadCount(0);
      } else {
        setUnreadCount((prev) => prev + delta);
      }
    }
    syncScrollIndicators();
  }, [filteredEntries.length, activeFilter]);

  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncScrollIndicators);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const jumpToLatest = () => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isAtBottomRef.current = true;
    setUnreadCount(0);
    syncScrollIndicators();
  };

  return (
    <section
      data-ui-element="legion-necromancer-channel"
      data-ui-state={filteredEntries.length === 0 ? "empty" : "populated"}
      data-ui-variant={activeFilter}
      className="crypt-panel rounded-2xl p-5 space-y-4 text-[var(--fg-bone)]"
    >
      <div className="flex flex-col gap-3 border-b border-[var(--border-hairline)] pb-3.5">
        <div className="flex items-start gap-2.5">
          <Mascot role="necromancer" size={32} className="mt-0.5 shrink-0" />
          <div>
            <h2 className="t-h3 text-base sm:text-lg font-bold text-[var(--fg-bone)]">
              <GlossedTerm term="Necromancer" /> Channel
            </h2>
            <p className="text-xs text-[var(--fg-ash)] mt-0.5">
              Decisions, asks, approvals and Skeleton communication
            </p>
          </div>
        </div>

        {/* Filters */}
        <div className="flex flex-wrap gap-1.5">
          {(["all", "decisions", "asks", "approvals", "messages"] as const).map((filter) => {
            const isSelected = activeFilter === filter;
            const label = filter.charAt(0).toUpperCase() + filter.slice(1);
            return (
              <button
                key={filter}
                type="button"
                aria-pressed={isSelected}
                onClick={() => {
                  for (const entry of entries) {
                    seenSeqsRef.current.add(entry.seq);
                  }
                  React.startTransition(() => setActiveFilter(filter));
                }}
                className={`crypt-btn-ghost crypt-btn-sm transition-colors ${
                  isSelected
                    ? "!bg-[var(--kiro-purple-soft)] !text-[var(--fg-bone)] !border-[var(--kiro-purple)] font-semibold"
                    : "text-[var(--fg-ash)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Entry List */}
      <div className="relative">
      <div
        ref={listRef}
        onScroll={syncScrollIndicators}
        className="space-y-3 max-h-96 overflow-y-auto pr-1 pb-2 focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
        tabIndex={0}
        role="region"
        aria-label="Necromancer channel entries"
      >
        {filteredEntries.length === 0 ? (
          <div
            key={`empty-${activeFilter}`}
            className="crypt-enter crypt-well rounded-xl text-xs text-[var(--fg-ash)] p-6 text-center"
          >
            {activeFilter === "decisions"
              ? runDone
                ? "No decisions were recorded in this run."
                : "No decisions recorded yet."
              : activeFilter === "asks"
              ? runDone
                ? "No asks were needed in this run."
                : "No asks recorded yet."
              : activeFilter === "approvals"
              ? runDone
                ? "No approvals were needed in this run."
                : "No approvals recorded yet."
              : activeFilter === "messages"
              ? runDone
                ? "No messages were recorded in this run."
                : "No messages recorded yet."
              : runDone
              ? "No asks or approvals were needed in this run."
              : "No channel entries recorded yet."}
          </div>
        ) : (
          filteredEntries.map((entry) => {
            // Only a Necromancer decision cites evidence; a Warden verdict or a
            // Pact approval is not an evidence-backed decision.
            const isDecision =
              entry.type === "decision" && entry.kind === "necromancer.decision";
            const hasRefs = entry.refs && entry.refs.length > 0;

            const tone: "violet" | "amber" | "emerald" | "neutral" =
              entry.type === "decision"
                ? "violet"
                : entry.type === "ask"
                ? "amber"
                : entry.type === "approval"
                ? "emerald"
                : "neutral";

            const accentBorder =
              entry.type === "decision"
                ? "border-l-4 border-l-[var(--spectral-violet)]"
                : entry.type === "ask"
                ? "border-l-4 border-l-[var(--arcane-amber)]"
                : entry.type === "approval"
                ? "border-l-4 border-l-[var(--state-risen)]"
                : "border-l-4 border-l-[var(--border-engraved)]";

            const isNewEntry =
              !seenSeqsRef.current.has(entry.seq) &&
              isNewlyAppendedChannelEntry(entry.seq, effectiveBaselineSeq);

            return (
              <div
                key={entry.id || `entry-${entry.seq}`}
                data-new-entry={isNewEntry ? "true" : undefined}
                className={`${
                  isNewEntry ? "crypt-enter " : ""
                }crypt-well rounded-xl text-xs p-3.5 space-y-2 ${accentBorder}`}
              >
                <div className="flex items-center justify-between border-b border-[var(--border-hairline)] pb-2 gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <StatusPill tone={tone} label={entry.type} />
                    {entry.actor && (
                      <span className="text-[var(--fg-parchment)] font-semibold">
                        {entry.actor}
                      </span>
                    )}
                    {entry.skeletonId && (
                      <span className="font-mono text-[var(--fg-ash)]">
                        ({entry.skeletonId})
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-[var(--fg-dust)] text-xs tabular-nums shrink-0">
                    seq #{entry.seq}
                  </span>
                </div>

                <div className="text-[var(--fg-bone)] whitespace-pre-wrap leading-relaxed">
                  {entry.text}
                </div>

                {/* Evidence links or "no evidence cited" */}
                {isDecision && (
                  <div className="pt-1 flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-[var(--fg-ash)]">Evidence:</span>
                    {hasRefs ? (
                      entry.refs!.map((ref, idx) => (
                        <span
                          key={idx}
                          className="crypt-kiro"
                          title={`Evidence reference: ${ref}`}
                        >
                          <StateGlyph family="kiro" variant="spec" />
                          <span>[{ref}]</span>
                        </span>
                      ))
                    ) : (
                      <span className="crypt-tag crypt-tag--wait">
                        <StateGlyph family="wait" variant="hourglass" />
                        <span>no evidence cited</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      {canScrollDown && (
        <div
          data-testid="channel-scroll-fade"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[var(--bg-slab)] via-[var(--bg-slab)]/85 to-transparent"
        />
      )}
      {unreadCount > 0 && (
        <button
          type="button"
          data-testid="channel-new-pill"
          onClick={jumpToLatest}
          className="crypt-btn-primary crypt-btn-sm absolute bottom-2 right-3 z-10 rounded-full shadow-[var(--shadow-slab)] whitespace-nowrap"
        >
          {unreadCount} new ↓
        </button>
      )}
      </div>
    </section>
  );
}

export default LegionNecromancerChannel;

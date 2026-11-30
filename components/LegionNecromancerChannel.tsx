"use client";

import React, { useState } from "react";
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
}

export function LegionNecromancerChannel({
  entries,
  initialFilter = "all",
  runDone = false,
}: LegionNecromancerChannelProps) {
  const [activeFilter, setActiveFilter] = useState<ChannelFilter>(initialFilter);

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
                onClick={() => setActiveFilter(filter)}
                className={`px-3 py-1.5 text-xs rounded-lg border transition-colors ${
                  isSelected
                    ? "bg-[var(--kiro-purple-soft)] text-[var(--fg-bone)] border-[var(--kiro-purple)] font-semibold"
                    : "bg-[var(--bg-recessed)] text-[var(--fg-ash)] border-[var(--border-hairline)] hover:text-[var(--fg-bone)] hover:border-[var(--border-engraved)]"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Entry List */}
      <div
        className="space-y-3 max-h-96 overflow-y-auto pr-1 focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
        tabIndex={0}
        role="region"
        aria-label="Necromancer channel entries"
      >
        {filteredEntries.length === 0 ? (
          <div className="crypt-well rounded-xl text-xs text-[var(--fg-ash)] p-6 text-center">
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

            return (
              <div
                key={entry.id || `entry-${entry.seq}`}
                className={`crypt-well rounded-xl text-xs p-3.5 space-y-2 ${accentBorder}`}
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
    </section>
  );
}

export default LegionNecromancerChannel;

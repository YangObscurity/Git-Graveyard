"use client";

import React, { useState } from "react";
import { CryptOrnament } from "./ui/CryptOrnament";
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
}

export interface LegionNecromancerChannelProps {
  entries: ChannelEntry[];
  initialFilter?: ChannelFilter;
}

export function LegionNecromancerChannel({
  entries,
  initialFilter = "all",
}: LegionNecromancerChannelProps) {
  const [activeFilter, setActiveFilter] = useState<ChannelFilter>(initialFilter);

  const filteredEntries = entries.filter((entry) => {
    if (activeFilter === "all") return true;
    if (activeFilter === "decisions") return entry.type === "decision";
    if (activeFilter === "asks") return entry.type === "ask";
    if (activeFilter === "approvals") return entry.type === "approval";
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
          <CryptOrnament
            kind="arch-sigil"
            className="w-5 h-5 text-[var(--state-risen-fg)] mt-0.5 shrink-0"
          />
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
                    ? "bg-[var(--necromancy-emerald-dim)] text-[var(--state-risen-fg)] border-[var(--necromancy-emerald-border)] font-semibold"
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
      <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
        {filteredEntries.length === 0 ? (
          <div className="crypt-well rounded-xl text-xs text-[var(--fg-ash)] p-6 text-center">
            {activeFilter === "decisions"
              ? "No decisions recorded yet."
              : activeFilter === "asks"
              ? "No asks recorded yet."
              : activeFilter === "approvals"
              ? "No approvals recorded yet."
              : activeFilter === "messages"
              ? "No messages recorded yet."
              : "No channel entries recorded yet."}
          </div>
        ) : (
          filteredEntries.map((entry) => {
            const isDecision = entry.type === "decision";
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
                ? "border-l-4 border-l-[var(--necromancy-emerald)]"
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

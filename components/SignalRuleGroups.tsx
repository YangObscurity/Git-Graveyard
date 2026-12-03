"use client";

import React, { useState } from "react";
import type { SignalChip as SignalChipType } from "@/lib/grimoire/autopsy";
import {
  groupSignalsByRule,
  type FileSignalGroup,
  type RuleSignalGroup,
} from "@/lib/ui/signal-groups";
import { SignalChip, type SignalChipData } from "./SignalChip";
import { StateGlyph } from "./ui/StateGlyph";

type ChipLike = SignalChipType | SignalChipData;

export interface SignalRuleGroupsProps {
  chipsByRule: Readonly<Record<string, readonly ChipLike[] | null | undefined>>;
  ruleIds: readonly string[];
  sha?: string;
  onOpenReceipt?: (chip: ChipLike) => void;
}

const NO_FILE_LABEL = "file not recorded";

function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Compresses a list of rule ids into compact ranges for the single empty-state
 * line, e.g. ["M2","M3","M4","M5","M6"] -> "M2–M6". Ids compress only when they
 * share a prefix and run consecutively; anything else is listed as-is.
 */
export function compressRuleIds(ids: readonly string[]): string {
  if (ids.length === 0) return "";
  const parsed = ids.map((id) => {
    const match = /^(.*?)(\d+)$/.exec(id);
    return match
      ? { prefix: match[1], n: Number(match[2]), id }
      : { prefix: id, n: Number.NaN, id };
  });

  const parts: string[] = [];
  let i = 0;
  while (i < parsed.length) {
    const start = parsed[i];
    let j = i;
    if (!Number.isNaN(start.n)) {
      while (
        j + 1 < parsed.length &&
        parsed[j + 1].prefix === start.prefix &&
        parsed[j + 1].n === parsed[j].n + 1
      ) {
        j++;
      }
    }
    parts.push(
      j > i ? `${start.prefix}${start.n}–${parsed[j].prefix}${parsed[j].n}` : start.id
    );
    i = j + 1;
  }
  return parts.join(", ");
}

interface FileRowProps {
  ruleId: string;
  group: FileSignalGroup<ChipLike>;
  sha?: string;
  onOpenReceipt?: (chip: ChipLike) => void;
}

function FileRow({ ruleId, group, sha, onOpenReceipt }: FileRowProps) {
  const fileLabel = group.hasFile ? group.file : NO_FILE_LABEL;
  return (
    <li
      data-testid="signal-file-row"
      data-file={group.file}
      data-signal-count={group.count}
      className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-3 py-2.5 first:pt-0 last:pb-0"
    >
      <div className="sm:w-60 shrink-0 min-w-0 flex items-baseline gap-2 pt-0.5">
        <code
          data-testid="signal-file-path"
          className={`text-xs break-all ${group.hasFile ? "text-[var(--fg-bone)]" : "text-[var(--fg-dust)]"}`}
        >
          {fileLabel}
        </code>
        <span className="text-xs text-[var(--fg-dust)] whitespace-nowrap tabular-nums">
          {countLabel(group.count, "signal")}
        </span>
      </div>
      <ul
        aria-label={`Rule ${ruleId} receipts in ${fileLabel}`}
        className="flex flex-wrap gap-1.5 min-w-0"
      >
        {group.signals.map((chip, idx) => (
          <li key={`${group.file}-${chip.line}-${idx}`}>
            <SignalChip
              chip={chip}
              sha={sha}
              variant="line"
              onOpenReceipt={onOpenReceipt}
            />
          </li>
        ))}
      </ul>
    </li>
  );
}

interface RuleSectionProps {
  group: RuleSignalGroup<ChipLike>;
  sha?: string;
  onOpenReceipt?: (chip: ChipLike) => void;
}

function RuleSection({ group, sha, onOpenReceipt }: RuleSectionProps) {
  const headingId = `rule-group-heading-${group.ruleId}`;
  const bodyId = `rule-group-body-${group.ruleId}`;
  // Rule groups default to expanded so every chip stays visible on load.
  const [expanded, setExpanded] = useState(true);
  return (
    <section
      data-testid={`rule-group-${group.ruleId}`}
      data-signal-count={group.count}
      aria-labelledby={headingId}
      className="crypt-panel p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--fg-ash)]">
        <h4 id={headingId} className="font-bold text-[var(--fg-bone)] inline-flex items-center gap-2">
          <button
            type="button"
            data-testid={`rule-group-toggle-${group.ruleId}`}
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-2 font-bold text-[var(--fg-bone)] cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
          >
            <StateGlyph family="fail" />
            <span>Rule {group.ruleId}</span>
            <span
              aria-hidden="true"
              className="crypt-chevron inline-block"
            >
              ▸
            </span>
          </button>
        </h4>
        <span className="text-xs text-[var(--fg-ash)] tabular-nums">
          {countLabel(group.count, "signal")} in{" "}
          {countLabel(group.files.length, "file")}
        </span>
      </div>
      <div
        id={bodyId}
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
        inert={!expanded}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="pt-3">
            <ul className="divide-y divide-[var(--border-hairline)]">
              {group.files.map((fileGroup) => (
                <FileRow
                  key={fileGroup.hasFile ? `file:${fileGroup.file}` : "no-file"}
                  ruleId={group.ruleId}
                  group={fileGroup}
                  sha={sha}
                  onOpenReceipt={onOpenReceipt}
                />
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * Signal_Chips grouped by rule (Requirement 5.3), then by file. Every
 * `file:line` receipt is rendered as its own copyable chip (Requirements 5.4
 * and 5.6). Rules without signals collapse to a single muted summary line so
 * the empty state is stated once instead of once per rule.
 */
export function SignalRuleGroups({
  chipsByRule,
  ruleIds,
  sha,
  onOpenReceipt,
}: SignalRuleGroupsProps) {
  const groups = groupSignalsByRule(chipsByRule, ruleIds);
  const populated = groups.filter((group) => group.count > 0);
  const empty = groups.filter((group) => group.count === 0);

  return (
    <div className="space-y-2" data-testid="grouped-signal-chips">
      {populated.map((group) => (
        <RuleSection
          key={group.ruleId}
          group={group}
          sha={sha}
          onOpenReceipt={onOpenReceipt}
        />
      ))}
      {empty.length > 0 && (
        <p
          data-testid="rule-groups-empty"
          className="px-1 text-xs text-[var(--fg-ash)]"
        >
          {empty.map((group) => (
            <span
              key={group.ruleId}
              data-testid={`rule-group-${group.ruleId}`}
              data-signal-count={0}
              className="sr-only"
            />
          ))}
          {compressRuleIds(empty.map((group) => group.ruleId))}: no signals
          detected
        </p>
      )}
    </div>
  );
}

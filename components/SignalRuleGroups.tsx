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

function EmptyRuleRow({ ruleId }: { ruleId: string }) {
  return (
    <div
      data-testid={`rule-group-${ruleId}`}
      data-signal-count={0}
      className="px-3.5 py-2 rounded-[var(--radius-well)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-crypt)] text-xs text-[var(--fg-ash)] flex items-center gap-2"
    >
      <StateGlyph family="idle" variant="dash" />
      <span>No signals detected for Rule {ruleId}.</span>
    </div>
  );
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
      className="crypt-panel p-4 space-y-3"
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
              className="crypt-chevron inline-block transition-transform duration-200 motion-reduce:transition-none"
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
    </section>
  );
}

/**
 * Signal_Chips grouped by rule (Requirement 5.3), then by file. Every
 * `file:line` receipt is rendered as its own copyable chip (Requirements 5.4
 * and 5.6); rules without signals collapse to one short line.
 */
export function SignalRuleGroups({
  chipsByRule,
  ruleIds,
  sha,
  onOpenReceipt,
}: SignalRuleGroupsProps) {
  const groups = groupSignalsByRule(chipsByRule, ruleIds);
  return (
    <div className="space-y-2" data-testid="grouped-signal-chips">
      {groups.map((group) =>
        group.count === 0 ? (
          <EmptyRuleRow key={group.ruleId} ruleId={group.ruleId} />
        ) : (
          <RuleSection
            key={group.ruleId}
            group={group}
            sha={sha}
            onOpenReceipt={onOpenReceipt}
          />
        )
      )}
    </div>
  );
}

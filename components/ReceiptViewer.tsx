"use client";

import React from "react";
import type {
  SignalChip as SignalChipType,
  Receipt,
} from "@/lib/grimoire/autopsy";
import type { RuleId } from "@/lib/grimoire/types";
import type { SignalChipData } from "./SignalChip";
import { StatusPill } from "./ui/StatusPill";

export interface ReceiptViewerProps {
  chip?: SignalChipType | SignalChipData | null;
  receipt?: Receipt | null;
  sha?: string;
  onClose?: () => void;
}

export function ReceiptViewer({
  chip,
  receipt,
  sha,
  onClose,
}: ReceiptViewerProps) {
  if (!chip && !receipt) {
    return null;
  }

  const activeRuleId: RuleId | string =
    chip?.ruleId ?? receipt?.ruleId ?? "M1";
  const activeFile = chip?.file ?? receipt?.file ?? "";
  const activeLine = chip?.line ?? receipt?.line ?? 0;
  const activeTarget =
    chip?.target ?? receipt?.target ?? `${activeFile}:${activeLine}`;
  const activeSha = sha || "(default branch head)";
  const snippet = chip?.snippet ?? receipt?.snippet ?? "";
  const uiState = snippet ? "ready" : "empty";

  return (
    <div
      data-testid="receipt-viewer-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-xs"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-viewer-title"
        data-testid="receipt-viewer"
        data-ui-element="receipt-viewer"
        data-ui-state={uiState}
        className="crypt-panel-engraved w-full max-w-2xl p-6 space-y-4 font-mono text-[var(--fg-parchment)] shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-[var(--border-hairline)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <StatusPill tone="emerald" label={String(activeRuleId)} />
            <h3
              id="receipt-viewer-title"
              className="text-sm font-semibold text-[var(--fg-bone)] truncate"
            >
              Receipt: {activeTarget}
            </h3>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              data-testid="receipt-viewer-close"
              className="crypt-btn-ghost crypt-btn-sm text-xs shrink-0"
            >
              Close
            </button>
          )}
        </div>

        {/* Location and Sha details */}
        <div className="crypt-well grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-3.5 text-[var(--fg-ash)]">
          <div>
            <span className="text-[var(--fg-ash)] block text-xs font-semibold mb-0.5">
              File &amp; Line:
            </span>
            <span className="text-[var(--fg-bone)] font-semibold break-all">
              {activeTarget}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)] block text-xs font-semibold mb-0.5">
              Analysed Commit SHA:
            </span>
            <span className="text-[var(--fg-bone)] font-semibold break-all">
              {activeSha}
            </span>
          </div>
        </div>

        {/* Source snippet line at the recorded file:line */}
        <div className="space-y-1.5">
          <div className="text-xs text-[var(--fg-ash)]">
            Source line at recorded position ({activeTarget}):
          </div>
          <div
            data-testid="receipt-source-container"
            className="crypt-well p-3 overflow-x-auto"
          >
            {snippet ? (
              <div className="crypt-receipt text-xs leading-relaxed">
                <span className="crypt-receipt__no tabular-nums">
                  {activeLine}
                </span>
                <pre
                  data-testid="receipt-source-line"
                  className="crypt-receipt__line crypt-receipt__line--hit font-mono m-0"
                >
                  {snippet}
                </pre>
              </div>
            ) : (
              <p
                data-testid="receipt-no-snippet"
                className="text-[var(--fg-ash)] text-xs"
              >
                Source line snippet not available in repository snapshot.
              </p>
            )}
          </div>
        </div>

        <div className="flex justify-end pt-2">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="crypt-btn-ghost crypt-btn-sm text-xs"
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

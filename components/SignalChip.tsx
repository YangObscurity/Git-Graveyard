"use client";

import React, { useEffect, useState } from "react";
import type {
  SignalChip as SignalChipType,
  Receipt,
} from "@/lib/grimoire/autopsy";
import type { RuleId } from "@/lib/grimoire/types";
import {
  hasUsableLine,
  receiptCopyValue,
  receiptTarget,
} from "@/lib/ui/signal-groups";

export interface SignalChipData {
  ruleId: RuleId | string;
  file: string;
  line: number;
  target?: string;
  clipboardPayload?: string;
  receipt?: Receipt;
  confidence?: string;
  matched?: string;
  snippet?: string;
}

/**
 * "full" shows the rule badge and the whole `file:line` receipt.
 * "line" is the compact chip used inside a file row: it shows the line only,
 * and keeps the full receipt in its accessible text, title and copy value.
 */
export type SignalChipVariant = "full" | "line";

export interface SignalChipProps {
  chip: SignalChipType | SignalChipData;
  sha?: string;
  onOpenReceipt?: (chip: SignalChipType | SignalChipData) => void;
  variant?: SignalChipVariant;
}

type CopyStatus = "idle" | "copied" | "failed";

const COPY_STATUS_RESET_MS = 2000;

const COPY_LABELS: Record<CopyStatus, string> = {
  idle: "Copy",
  copied: "Copied",
  failed: "Copy failed",
};

function CopyIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="w-3 h-3"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" />
      <path d="M3 10.5V3.5A1.5 1.5 0 0 1 4.5 2h6" />
    </svg>
  );
}

type SignalSeverity = "critical" | "high" | "medium" | "low" | "info";

function resolveSignalSeverity(
  ruleId: string,
  confidence?: string
): SignalSeverity {
  const conf = confidence?.toLowerCase();
  const rule = ruleId.toUpperCase();

  if (conf === "high") {
    return rule === "M1" ? "critical" : "high";
  }
  if (conf === "medium") {
    return "medium";
  }
  if (conf === "low") {
    return "low";
  }
  if (rule === "M1") return "critical";
  if (rule === "M2") return "high";
  if (rule === "M3" || rule === "M4") return "medium";
  if (rule === "M5" || rule === "M6") return "info";
  return "info";
}

const SEVERITY_STYLES: Record<
  SignalSeverity,
  { container: string; badge: string }
> = {
  critical: {
    container:
      "border-[var(--crimson-seal-border)] hover:border-[var(--crimson-seal)] bg-[var(--crimson-seal-dim)]",
    badge:
      "bg-[var(--crimson-seal-dim)] border-[var(--crimson-seal-border)] text-[var(--state-fail-fg)]",
  },
  high: {
    container:
      "border-[var(--crimson-seal-border)] hover:border-[var(--crimson-seal)] bg-[var(--crimson-seal-dim)]",
    badge:
      "bg-[var(--crimson-seal-dim)] border-[var(--crimson-seal-border)] text-[var(--state-fail-fg)]",
  },
  medium: {
    container:
      "border-[var(--arcane-amber-border)] hover:border-[var(--arcane-amber)] bg-[var(--arcane-amber-dim)]",
    badge:
      "bg-[var(--arcane-amber-dim)] border-[var(--arcane-amber-border)] text-[var(--state-wait-fg)]",
  },
  low: {
    container:
      "border-[var(--border-engraved)] hover:border-[var(--fg-ash)] bg-[var(--bg-slab)]",
    badge:
      "bg-[var(--bg-slab-hover)] border-[var(--border-engraved)] text-[var(--fg-bone)]",
  },
  info: {
    container:
      "border-[var(--border-hairline)] hover:border-[var(--border-engraved)]",
    badge:
      "bg-[var(--bg-slab)] border-[var(--border-engraved)] text-[var(--fg-parchment)]",
  },
};

export function SignalChip({
  chip,
  sha,
  onOpenReceipt,
  variant = "full",
}: SignalChipProps) {
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");

  useEffect(() => {
    if (copyStatus === "idle") return;
    const timer = setTimeout(() => setCopyStatus("idle"), COPY_STATUS_RESET_MS);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  const ruleId = chip.ruleId || "M1";
  const file = chip.file || "";
  const target = receiptTarget(chip);
  const clipboardPayload = receiptCopyValue(chip);
  const receiptFormatted = chip.receipt?.formatted || `${ruleId} ${target}`;
  const severity = resolveSignalSeverity(ruleId, chip.confidence);
  const styles = SEVERITY_STYLES[severity];
  const isLineVariant = variant === "line";

  async function handleCopy(e: React.MouseEvent) {
    e.stopPropagation();
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyStatus("failed");
      return;
    }
    try {
      await navigator.clipboard.writeText(clipboardPayload);
      setCopyStatus("copied");
    } catch {
      // Shown to the user as "Copy failed" plus the live status text below.
      setCopyStatus("failed");
    }
  }

  function handleOpen(e: React.MouseEvent) {
    e.preventDefault();
    if (onOpenReceipt) {
      onOpenReceipt(chip);
    }
  }

  return (
    <div
      data-testid="signal-chip"
      data-ui-element="signal-chip"
      data-ui-state={severity}
      data-ui-variant={ruleId}
      data-chip-variant={variant}
      data-rule-id={ruleId}
      data-target={target}
      data-sha={sha}
      title={receiptFormatted}
      className={`crypt-well inline-flex items-center font-mono text-[var(--fg-parchment)] text-xs transition-all duration-200 motion-reduce:transition-none hover:shadow-sm ${
        isLineVariant ? "gap-1.5 pl-2.5 pr-1.5 py-1" : "gap-2 px-2.5 py-1.5"
      } ${styles.container}`}
    >
      {/* Rule and file:line receipt */}
      <button
        type="button"
        onClick={handleOpen}
        data-testid="signal-chip-receipt-button"
        className="flex items-center gap-1.5 hover:text-[var(--fg-bone)] cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] rounded"
        title={`View source receipt line ${receiptFormatted}`}
      >
        {isLineVariant ? (
          <span
            data-testid="signal-chip-target"
            className="underline decoration-dotted underline-offset-2 text-[var(--fg-bone)] tabular-nums"
          >
            {/* The full receipt stays in the text; only the line is drawn,
                because the rule and file are shown by the surrounding row. */}
            <span className="sr-only">{`${ruleId} ${file}`}</span>
            {hasUsableLine(chip) ? `:${chip.line}` : ":line not recorded"}
          </span>
        ) : (
          <>
            <span
              className={`px-1.5 py-0.5 rounded-[var(--radius-tag)] border text-xs font-bold uppercase ${styles.badge}`}
            >
              {ruleId}
            </span>
            <span
              data-testid="signal-chip-target"
              className="underline decoration-dotted underline-offset-2 text-[var(--fg-bone)]"
            >
              {target}
            </span>
          </>
        )}
      </button>

      {/* Copy control (Requirement 5.6) */}
      <button
        type="button"
        onClick={handleCopy}
        data-testid="signal-chip-copy"
        data-clipboard-payload={clipboardPayload}
        data-copy-status={copyStatus}
        className={`rounded-[var(--radius-tag)] bg-[var(--bg-slab)] hover:bg-[var(--bg-slab-hover)] text-[var(--fg-ash)] hover:text-[var(--fg-bone)] text-xs cursor-pointer border border-[var(--border-control)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] ${
          isLineVariant ? "inline-flex items-center gap-1 px-1.5 py-0.5" : "px-2 py-0.5"
        }`}
        title={`Copy ${clipboardPayload} to clipboard`}
        aria-label={
          copyStatus === "idle"
            ? `Copy ${clipboardPayload} to clipboard`
            : `${COPY_LABELS[copyStatus]} — ${clipboardPayload}`
        }
      >
        {isLineVariant && copyStatus === "idle" ? <CopyIcon /> : COPY_LABELS[copyStatus]}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {copyStatus === "copied"
          ? `Copied ${clipboardPayload}`
          : copyStatus === "failed"
          ? `Could not copy ${clipboardPayload} to the clipboard. The browser did not allow clipboard access.`
          : ""}
      </span>
    </div>
  );
}

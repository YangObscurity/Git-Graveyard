"use client";

import React, { useEffect, useRef, useState } from "react";
import { announcePolite, formatExpiryAdvanceWarning } from "./a11y/AriaAnnouncer";
import { CryptOrnament } from "./ui/CryptOrnament";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface ApprovalData {
  approvalId: string;
  command: string;
  cwd?: string;
  riskClass?: string;
  reason?: string;
  skeletonId?: string;
  expiresAt?: number;
  candidateSha256?: string;
  grimoireSummary?: string;
  status?: "pending" | "resolved";
  resolution?: string;
}

export interface LegionApprovalCardProps {
  approval: ApprovalData;
  onDecision?: (
    approvalId: string,
    decision: "approve_once" | "approve_pattern" | "deny" | "deny_and_lay_to_rest"
  ) => void;
  disabled?: boolean;
  submitting?: boolean;
  /** Event/replay clock timestamp in ms; when provided, expiry is judged against it instead of Date.now(). */
  referenceTimeMs?: number | null;
}

export function LegionApprovalCard({
  approval,
  onDecision,
  disabled = false,
  submitting = false,
  referenceTimeMs,
}: LegionApprovalCardProps) {
  const [liveNowMs, setLiveNowMs] = useState<number>(() =>
    typeof referenceTimeMs === "number" ? referenceTimeMs : Date.now()
  );

  useEffect(() => {
    if (typeof referenceTimeMs === "number") {
      return;
    }
    if (!approval.expiresAt) {
      return;
    }
    setLiveNowMs(Date.now());
    const interval = setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [approval.expiresAt, referenceTimeMs]);

  const effectiveNow =
    typeof referenceTimeMs === "number" ? referenceTimeMs : liveNowMs;
  const diffMs =
    typeof approval.expiresAt === "number"
      ? approval.expiresAt - effectiveNow
      : null;
  const isExpiredByTime = diffMs !== null && diffMs <= 0;

  let remainingText = "Not reported";
  if (diffMs !== null) {
    if (diffMs <= 0) {
      remainingText = "Expired: denied";
    } else {
      const totalSec = Math.floor(diffMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      remainingText = `Expires in ${mins}m ${secs.toString().padStart(2, "0")}s`;
    }
  }

  const announcedExpiredRef = useRef(false);
  useEffect(() => {
    if (typeof referenceTimeMs === "number") return;
    if (isExpiredByTime && approval.status !== "resolved" && !announcedExpiredRef.current) {
      announcedExpiredRef.current = true;
      announcePolite("Approval expired; automatically denied.");
    }
  }, [approval.status, isExpiredByTime, referenceTimeMs]);

  const exactCommand = approval.command || "Not reported";
  const workingDir = approval.cwd || "Not reported";
  const riskClass = approval.riskClass || "Not reported";
  const reason = approval.reason || "Not reported";
  const requestingSkeleton = approval.skeletonId || "Not reported";
  const expiryTimeText = approval.expiresAt
    ? `${new Date(approval.expiresAt).toISOString()} (${remainingText})`
    : "Not reported";

  const isResolved = approval.status === "resolved";
  const isApproved =
    isResolved && (approval.resolution || "").toLowerCase().startsWith("approve");
  const isRejected = (isResolved && !isApproved) || (!isResolved && isExpiredByTime);

  const expiryWarning =
    !isResolved && diffMs !== null && diffMs > 0
      ? formatExpiryAdvanceWarning(diffMs / 1000, 15, "Approval")
      : null;

  const uiState: "pending" | "submitting" | "approved" | "rejected" = submitting
    ? "submitting"
    : isApproved
    ? "approved"
    : isRejected
    ? "rejected"
    : "pending";

  const cardToneClass = isApproved
    ? "border-[var(--necromancy-emerald-border)]"
    : isRejected
    ? "border-[var(--crimson-seal-border)]"
    : expiryWarning
    ? "border-[var(--arcane-amber)] shadow-[var(--shadow-slab),var(--glow-amber)]"
    : "border-[var(--arcane-amber-border)]";

  const sealColorClass = isApproved
    ? "text-[var(--state-risen-fg)]"
    : isRejected
    ? "text-[var(--state-fail-fg)]"
    : "text-[var(--state-wait-fg)]";

  const buttonsDisabled = disabled || submitting || isExpiredByTime;
  const disabledReason = isExpiredByTime
    ? "Approval expired (denied)"
    : disabled
    ? "Approval actions are disabled"
    : undefined;

  return (
    <div
      data-ui-element="legion-approval-card"
      data-ui-state={uiState}
      data-approval-id={approval.approvalId}
      className={`crypt-panel-engraved rounded-2xl p-4 sm:p-5 space-y-4 text-[var(--fg-bone)] ${cardToneClass}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between border-b border-[var(--border-hairline)] pb-3 gap-2">
        <div className="flex items-center gap-2.5 flex-wrap">
          <CryptOrnament
            kind="wax-seal"
            sealed={!isRejected}
            className={`w-7 h-7 ${sealColorClass}`}
          />
          <StatusPill
            tone={isApproved ? "emerald" : isRejected ? "crimson" : "amber"}
            pulse={!isResolved && !isExpiredByTime}
            label={
              isResolved
                ? isApproved
                  ? "Seal Approved"
                  : "Seal Denied"
                : isExpiredByTime
                ? "Seal Denied"
                : "Approval Required"
            }
            icon={
              <StateGlyph
                family={isApproved ? "risen" : isRejected ? "fail" : "wait"}
                variant={
                  isApproved
                    ? "seal"
                    : isRejected
                    ? "seal-broken"
                    : "hourglass"
                }
              />
            }
            uiState={uiState}
          />
          <span className="font-mono text-xs text-[var(--fg-ash)]">
            ID: {approval.approvalId}
          </span>
        </div>
        <div
          className={`font-mono text-left sm:text-right text-xs ${
            isExpiredByTime
              ? "text-[var(--state-fail-fg)]"
              : "text-[var(--state-wait-fg)]"
          }`}
        >
          <span className="font-semibold tabular-nums">{remainingText}</span>
        </div>
      </div>

      {expiryWarning && (
        <div
          data-testid="approval-expiry-warning"
          role="alert"
          className="crypt-notice crypt-notice--wait rounded-xl text-xs text-[var(--state-wait-fg)]"
        >
          <StateGlyph family="wait" variant="flame" />
          <span>
            {expiryWarning} Answer before the deadline. If it passes, the command
            is denied and the Skeleton re-plans.
          </span>
        </div>
      )}

      {isExpiredByTime && !isResolved && (
        <div
          data-testid="approval-expired-notice"
          className="crypt-notice crypt-notice--fail rounded-xl text-xs text-[var(--state-fail-fg)]"
        >
          <StateGlyph family="fail" variant="clock" />
          <span>Approval expired; automatically denied.</span>
        </div>
      )}

      <div className="space-y-3 text-sm">
        <div>
          <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
            Exact Command
          </span>
          <code className="crypt-well rounded-xl font-mono text-xs sm:text-sm text-[var(--fg-bone)] p-3 block overflow-x-auto mt-1.5">
            {exactCommand}
          </code>
        </div>

        {(approval.candidateSha256 || approval.grimoireSummary) && (
          <div className="crypt-well rounded-xl p-3 grid grid-cols-1 gap-3 text-xs border-[var(--arcane-amber-border)]">
            {approval.candidateSha256 && (
              <div className="min-w-0">
                <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
                  candidateSha256 Verification
                </span>
                <code className="font-mono text-[var(--state-risen-fg)] break-all text-xs mt-0.5 block">
                  {approval.candidateSha256}
                </code>
              </div>
            )}
            {approval.grimoireSummary && (
              <div>
                <span className="text-xs uppercase tracking-wider text-[var(--fg-ash)] block">
                  Grimoire Gate Summary
                </span>
                <span className="text-[var(--fg-parchment)] mt-0.5 block">
                  {approval.grimoireSummary}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="crypt-well rounded-xl p-3 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <span className="text-[var(--fg-ash)]">Working Directory: </span>
            <span
              className={`font-mono ${
                approval.cwd ? "text-[var(--fg-bone)]" : "text-[var(--fg-dust)]"
              }`}
            >
              {workingDir}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)]">Risk Class: </span>
            <span
              className={
                approval.riskClass
                  ? "text-[var(--state-wait-fg)] font-semibold"
                  : "text-[var(--fg-dust)]"
              }
            >
              {riskClass}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)]">Requesting Skeleton: </span>
            <span
              className={`font-mono ${
                approval.skeletonId
                  ? "text-[var(--fg-bone)]"
                  : "text-[var(--fg-dust)]"
              }`}
            >
              {requestingSkeleton}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)]">Expiry Time: </span>
            <span
              className={`font-mono ${
                approval.expiresAt
                  ? "text-[var(--fg-parchment)]"
                  : "text-[var(--fg-dust)]"
              }`}
            >
              {expiryTimeText}
            </span>
          </div>
        </div>

        <div className="text-xs px-1">
          <span className="text-[var(--fg-ash)]">Reason: </span>
          <span
            className={
              approval.reason
                ? "text-[var(--fg-parchment)]"
                : "text-[var(--fg-dust)]"
            }
          >
            {reason}
          </span>
        </div>
      </div>

      {isResolved ? (
        <div className="text-xs text-[var(--fg-ash)] border-t border-[var(--border-hairline)] pt-3">
          Status: Resolved ({approval.resolution || "completed"})
        </div>
      ) : (
        <div className="border-t border-[var(--border-hairline)] pt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "approve_once")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-primary crypt-btn-sm"
          >
            Approve once
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "approve_pattern")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-ghost crypt-btn-sm border-[var(--necromancy-emerald-border)] text-[var(--state-risen-fg)]"
          >
            Approve this pattern for the run
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "deny")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-ghost crypt-btn-sm"
          >
            Deny
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "deny_and_lay_to_rest")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-danger crypt-btn-sm"
          >
            Deny and lay to rest
          </button>
        </div>
      )}
    </div>
  );
}

export default LegionApprovalCard;

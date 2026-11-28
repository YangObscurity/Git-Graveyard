"use client";

import React, { useEffect, useState } from "react";
import { formatExpiryAdvanceWarning } from "./a11y/AriaAnnouncer";
import { CryptOrnament } from "./ui/CryptOrnament";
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
      remainingText = "Expired";
    } else {
      const totalSec = Math.floor(diffMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      remainingText = `Expires in ${mins}m ${secs.toString().padStart(2, "0")}s`;
    }
  }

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
    ? "border-emerald-500/45 shadow-[0_0_24px_-8px_rgba(16,185,129,0.28)]"
    : isRejected
    ? "border-rose-500/45 shadow-[0_0_24px_-8px_rgba(244,63,94,0.28)]"
    : "border-amber-500/50 shadow-[0_0_24px_-8px_rgba(245,158,11,0.26)]";

  const sealColorClass = isApproved
    ? "text-emerald-400"
    : isRejected
    ? "text-rose-400"
    : "text-amber-400";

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
      className={`crypt-panel-engraved p-5 space-y-4 font-mono text-bone ${cardToneClass}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between border-b border-white/[0.08] pb-3 gap-2">
        <div className="flex items-center gap-3 flex-wrap">
          <CryptOrnament kind="wax-seal" className={`w-7 h-7 ${sealColorClass}`} />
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
            uiState={uiState}
          />
          <span className="text-xs text-ash">ID: {approval.approvalId}</span>
        </div>
        <div
          className={`text-left sm:text-right text-xs ${
            isExpiredByTime ? "text-rose-300" : "text-amber-300"
          }`}
        >
          <span className="font-semibold tabular-nums">{remainingText}</span>
        </div>
      </div>

      {expiryWarning && (
        <div
          data-testid="approval-expiry-warning"
          role="alert"
          className="crypt-notice crypt-notice--wait text-xs text-amber-200"
        >
          <span aria-hidden="true">[!]</span>
          <span>{expiryWarning} Automatically denied on expiry.</span>
        </div>
      )}

      {isExpiredByTime && !isResolved && (
        <div
          data-testid="approval-expired-notice"
          className="crypt-notice crypt-notice--fail text-xs text-rose-200"
        >
          <span aria-hidden="true">[✕]</span>
          <span>Approval expired; automatically denied.</span>
        </div>
      )}

      <div className="space-y-3 text-sm">
        <div>
          <span className="text-xs uppercase tracking-wider text-dust block">
            Exact Command
          </span>
          <code className="crypt-well text-xs md:text-sm text-amber-200 p-2.5 block overflow-x-auto mt-1">
            {exactCommand}
          </code>
        </div>

        {(approval.candidateSha256 || approval.grimoireSummary) && (
          <div className="crypt-well p-3 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs border-amber-500/20">
            {approval.candidateSha256 && (
              <div className="min-w-0">
                <span className="text-xs uppercase tracking-wider text-dust block">
                  candidateSha256 Verification
                </span>
                <code className="text-emerald-300 break-all text-xs mt-0.5 block">
                  {approval.candidateSha256}
                </code>
              </div>
            )}
            {approval.grimoireSummary && (
              <div>
                <span className="text-xs uppercase tracking-wider text-dust block">
                  Grimoire Gate Summary
                </span>
                <span className="text-parchment mt-0.5 block">
                  {approval.grimoireSummary}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="crypt-well p-3 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div>
            <span className="text-dust">Working Directory: </span>
            <span className={approval.cwd ? "text-bone" : "text-ash"}>{workingDir}</span>
          </div>
          <div>
            <span className="text-dust">Risk Class: </span>
            <span className={approval.riskClass ? "text-amber-300 font-semibold" : "text-ash"}>
              {riskClass}
            </span>
          </div>
          <div>
            <span className="text-dust">Requesting Skeleton: </span>
            <span className={approval.skeletonId ? "text-bone" : "text-ash"}>
              {requestingSkeleton}
            </span>
          </div>
          <div>
            <span className="text-dust">Expiry Time: </span>
            <span className={approval.expiresAt ? "text-parchment" : "text-ash"}>
              {expiryTimeText}
            </span>
          </div>
        </div>

        <div className="text-xs px-1">
          <span className="text-dust">Reason: </span>
          <span className={approval.reason ? "text-parchment" : "text-ash"}>{reason}</span>
        </div>
      </div>

      {isResolved ? (
        <div className="text-xs text-ash border-t border-white/[0.08] pt-3">
          Status: Resolved ({approval.resolution || "completed"})
        </div>
      ) : (
        <div className="border-t border-white/[0.08] pt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "approve_once")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-primary px-3 py-1.5 text-xs rounded"
          >
            Approve once
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "approve_pattern")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-ghost px-3 py-1.5 text-xs rounded border-emerald-500/40 text-emerald-300 hover:border-emerald-400/60"
          >
            Approve this pattern for the run
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "deny")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-ghost px-3 py-1.5 text-xs rounded"
          >
            Deny
          </button>
          <button
            type="button"
            onClick={() => onDecision?.(approval.approvalId, "deny_and_lay_to_rest")}
            disabled={buttonsDisabled}
            title={disabledReason}
            className="crypt-btn-danger px-3 py-1.5 text-xs rounded"
          >
            Deny and lay to rest
          </button>
        </div>
      )}
    </div>
  );
}

export default LegionApprovalCard;

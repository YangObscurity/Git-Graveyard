"use client";

import React, { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import type {
  DeathCertificate,
  BaselineCommandRow,
  FailureClassification,
} from "@/lib/exhume/death-certificate";
import { postControl } from "@/lib/ui/api";
import { routes } from "@/lib/ui/run-routes";
import { Mascot } from "./ui/Mascot";
import { SealBadge } from "./ui/SealBadge";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { ReceiptViewer } from "./ReceiptViewer";
import type { SignalChipData } from "./SignalChip";
import { GlossedTerm } from "@/components/GlossedTerm";

export function formatDeathCertificateTable(cert: DeathCertificate): string {
  const headers = ["Step", "Command", "Status", "Exit Code", "Reason / Notes"];
  const rowsData: string[][] = [];

  const rows = cert.rows && cert.rows.length > 0
    ? cert.rows
    : [
        ...(cert.runtimes ?? []),
        cert.install,
        ...(cert.retry ? [cert.retry] : []),
        cert.build,
        cert.test,
      ].filter(Boolean);

  for (const r of rows) {
    const exitStr =
      r.exitCode !== undefined && r.exitCode !== null ? String(r.exitCode) : "-";
    const note = r.ruleId
      ? `Rule: ${r.ruleId}${r.reason ? ` (${r.reason})` : ""}`
      : r.reason ?? "-";
    rowsData.push([r.step, r.command, r.status, exitStr, note]);
  }

  const colWidths = headers.map((h, i) =>
    Math.max(h.length, ...rowsData.map((row) => (row[i] ?? "").length))
  );

  const headerLine =
    "| " +
    headers.map((h, i) => h.padEnd(colWidths[i])).join(" | ") +
    " |";
  const separatorLine =
    "|-" +
    colWidths.map((w) => "-".repeat(w)).join("-|-") +
    "-|";
  const bodyLines = rowsData.map(
    (row) =>
      "| " +
      row.map((cell, i) => cell.padEnd(colWidths[i])).join(" | ") +
      " |"
  );

  return [headerLine, separatorLine, ...bodyLines].join("\n");
}

export interface DeathCertificateViewProps {
  certificate: DeathCertificate;
  runId?: string;
  onNavigateToPact?: (runId?: string) => void;
  onStopHere?: () => void;
}

/**
 * A long mono error/output block clamped to ~6.5rem with a bottom fade, plus a
 * "Show full output" control. Keeps the first error lines visible without
 * flushing a wall of text into the certificate.
 */
function ClampedReceipt({ lines }: { lines: string[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="space-y-1.5">
      <div className="crypt-well p-3 pb-4">
        <div
          data-open={expanded ? "true" : "false"}
          className={`crypt-receipt text-xs ${
            expanded
              ? ""
              : "max-h-[6.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,black_72%,transparent)] [-webkit-mask-image:linear-gradient(to_bottom,black_72%,transparent)]"
          }`}
        >
          {lines.map((line, lineIdx) => {
            const isHit =
              /Error:|ReferenceError|TypeError|SyntaxError|FAIL|AssertionError/i.test(
                line
              ) || lineIdx === 0;
            return (
              <React.Fragment key={lineIdx}>
                <span className="crypt-receipt__no tabular-nums">
                  {lineIdx + 1}
                </span>
                <span
                  className={`crypt-receipt__line ${
                    isHit ? "crypt-receipt__line--hit" : ""
                  }`}
                >
                  {line || " "}
                </span>
              </React.Fragment>
            );
          })}
        </div>
      </div>
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="crypt-btn-ghost crypt-btn-sm text-xs"
      >
        {expanded ? "Hide captured excerpt" : "Show captured excerpt"}
      </button>
    </div>
  );
}

export function DeathCertificateView({
  certificate,
  runId,
  onNavigateToPact,
  onStopHere,
}: DeathCertificateViewProps) {
  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }

  const [stopped, setStopped] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [digestCopied, setDigestCopied] = useState(false);
  const downloadNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selectedFailureReceipt, setSelectedFailureReceipt] =
    useState<SignalChipData | null>(null);

  // Clear the download-notice timer on unmount.
  useEffect(() => {
    return () => {
      if (downloadNoticeTimer.current) {
        clearTimeout(downloadNoticeTimer.current);
      }
    };
  }, []);

  function showDownloadNotice(message: string) {
    setDownloadNotice(message);
    if (downloadNoticeTimer.current) {
      clearTimeout(downloadNoticeTimer.current);
    }
    downloadNoticeTimer.current = setTimeout(() => {
      setDownloadNotice(null);
    }, 3000);
  }

  const isHealthy = Boolean(certificate.healthy);
  const failureClasses = certificate.failureClasses || [];
  const failures = certificate.failures || [];
  const canOpenPact = Boolean(runId || onNavigateToPact);

  // Rows from certificate
  const rows: readonly BaselineCommandRow[] =
    certificate.rows && certificate.rows.length > 0
      ? certificate.rows
      : [
          ...(certificate.runtimes ?? []),
          certificate.install,
          ...(certificate.retry ? [certificate.retry] : []),
          certificate.build,
          certificate.test,
        ].filter(Boolean);

  const uiState = rows.length > 0 ? "ready" : "empty";

  // When install fails, build and test never ran. They are shown as the primary
  // finding (install) with the later steps explicitly marked "Not run". A retry
  // row that passed means the install ultimately succeeded, so the later steps
  // did run and must show their real statuses.
  const installRow = rows.find((r) => r.step === "install");
  const retryRow = rows.find((r) => r.step === "retry");
  const finalInstallRow = retryRow ?? installRow;
  const installFailed =
    String(finalInstallRow?.status || "").toLowerCase() === "failed";

  // The install failure is the single failure statement. Its chips and first
  // error lines live in that one banner instead of repeating in a second block.
  const failureClassChips = failureClasses.map((fc) => (
    <StatusPill key={fc} testId="failure-class-chip" tone="crimson" label={fc} />
  ));
  const primaryFailure =
    failures.find((f) => f.step === finalInstallRow?.step) ?? failures[0];
  const primaryErrorText =
    primaryFailure?.excerpt ||
    finalInstallRow?.errorExcerpt ||
    finalInstallRow?.reason ||
    primaryFailure?.message ||
    "";
  const primaryErrorLines = primaryErrorText
    ? primaryErrorText.split(/\r?\n/)
    : [];

  function displayStatusForRow(r: BaselineCommandRow): {
    label: string;
    tone: "emerald" | "amber" | "crimson" | "neutral";
    notRun: boolean;
  } {
    const statusLower = String(r.status || "").toLowerCase();
    const isNoTestsFound =
      statusLower === "no tests found" || r.status === "No tests found";
    if (installFailed && (r.step === "build" || r.step === "test")) {
      return { label: "Not run", tone: "neutral", notRun: true };
    }
    if (statusLower === "passed") {
      return { label: r.status, tone: "emerald", notRun: false };
    }
    if (statusLower === "failed") {
      return { label: r.status, tone: "crimson", notRun: false };
    }
    if (isNoTestsFound) {
      return {
        label: r.ruleId ? `No tests found (${r.ruleId})` : "No tests found",
        tone: "amber",
        notRun: false,
      };
    }
    return { label: r.status || "Not run", tone: "neutral", notRun: true };
  }

  function openFailureReceipt(failure: FailureClassification) {
    const refText = failure.ref || failure.step;
    const match = refText.match(/^(.*?):(\d+)$/);
    const file = match ? match[1] : refText;
    const line = match ? Number(match[2]) : 0;
    setSelectedFailureReceipt({
      ruleId: failure.ruleId || failure.class,
      file,
      line,
      target: refText,
      snippet: failure.excerpt || failure.message,
    });
  }

  function handleNavigatePact() {
    if (onNavigateToPact) {
      onNavigateToPact(runId);
      return;
    }
    // A Pact belongs to a run. Without one there is nowhere to go.
    if (!runId) return;
    const target = routes.pact(runId);
    if (router) {
      try {
        (
          router as unknown as {
            push(url: string, opts?: { transitionTypes?: string[] }): void;
          }
        ).push(target, { transitionTypes: ["ritual-forward"] });
      } catch {
        router.push(target);
      }
    } else if (typeof window !== "undefined") {
      window.location.href = target;
    }
  }

  async function handleStop() {
    if (onStopHere) {
      setStopped(true);
      onStopHere();
      return;
    }
    if (!runId) {
      setStopped(true);
      return;
    }
    setStopping(true);
    setStopError(null);
    const result = await postControl(runId, "stop", "Failed to stop the run");
    setStopping(false);
    if (!result.ok) {
      setStopError(`${result.message} The run is still active; try again.`);
      return;
    }
    setStopped(true);
  }

  function handleDownloadJson() {
    try {
      const dataStr =
        "data:text/json;charset=utf-8," +
        encodeURIComponent(JSON.stringify(certificate, null, 2));
      const downloadAnchor = document.createElement("a");
      downloadAnchor.setAttribute("href", dataStr);
      downloadAnchor.setAttribute(
        "download",
        `death-certificate-${certificate.baseSha?.slice(0, 7) || "run"}.json`
      );
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      showDownloadNotice("Death Certificate downloaded as JSON.");
    } catch {
      // Ignore
    }
  }

  function handleDownloadMarkdown() {
    try {
      const tableText = formatDeathCertificateTable(certificate);
      const dataStr =
        "data:text/markdown;charset=utf-8," + encodeURIComponent(tableText);
      const downloadAnchor = document.createElement("a");
      downloadAnchor.setAttribute("href", dataStr);
      downloadAnchor.setAttribute(
        "download",
        `death-certificate-${certificate.baseSha?.slice(0, 7) || "run"}.md`
      );
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
      showDownloadNotice("Death Certificate table downloaded as Markdown.");
    } catch {
      // Ignore
    }
  }

  async function handleCopyDigest() {
    const digest = certificate.sha256;
    if (!digest) return;
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(digest);
      setDigestCopied(true);
      setTimeout(() => setDigestCopied(false), 2000);
    } catch {
      // Clipboard access denied; the digest is still readable in full.
    }
  }

  return (
    <div
      id="death-certificate-view"
      data-testid="death-certificate-view"
      data-ui-element="death-certificate"
      data-ui-state={uiState}
      className="crypt-sheet font-mono text-xs scroll-mt-20"
    >
      {/* Header and metadata */}
      <div className="crypt-sheet__head">
        <div className="flex items-start gap-3.5 min-w-0">
          <Mascot
            role="scribe"
            size={44}
            state={isHealthy ? "done" : "idle"}
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusPill
                tone={isHealthy ? "emerald" : "crimson"}
                label="Baseline Record"
              />
              <h3 className="font-serif-ritual text-xl font-bold text-[var(--fg-bone)]">
                <GlossedTerm term="Death_Certificate">Death Certificate</GlossedTerm>
              </h3>
            </div>
            <p className="text-[var(--fg-ash)] text-xs mt-1">
              Recorded baseline execution results on base commit{" "}
              <code className="text-[var(--fg-bone)] bg-[var(--bg-recessed)] px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)]">
                {certificate.baseSha || "HEAD"}
              </code>
              .
            </p>
          </div>
        </div>

        {/* Seal Stamp & SHA-256 Fingerprint */}
        <div className="flex items-center gap-3.5 shrink-0">
          <span className="crypt-stamp is-pressing" aria-hidden="true">
            <SealBadge variant={isHealthy ? "check" : "shield"} size={44} />
          </span>
          <div className="crypt-well px-3 py-2 text-left sm:text-right max-w-full">
            <span className="text-xs text-[var(--fg-ash)] block">
              Certificate Digest (SHA-256)
            </span>
            {certificate.sha256 ? (
              <>
                <button
                  type="button"
                  data-testid="death-certificate-sha256"
                  onClick={handleCopyDigest}
                  title={`Copy ${certificate.sha256} to clipboard`}
                  className="group inline-flex items-start gap-2 text-left text-xs text-[var(--fg-bone)] font-mono break-all cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
                >
                  <span className="sr-only">Copy certificate digest </span>
                  <span className="break-all">{certificate.sha256}</span>
                  <span
                    className="shrink-0 text-[var(--fg-ash)] group-hover:text-[var(--state-risen-fg)]"
                  >
                    {digestCopied ? "Copied" : "Copy"}
                  </span>
                </button>
                <span role="status" aria-live="polite" className="sr-only">
                  {digestCopied ? "Certificate digest copied to clipboard" : ""}
                </span>
              </>
            ) : (
              <span
                data-testid="death-certificate-sha256"
                className="text-xs text-[var(--fg-bone)] font-mono"
              >
                -
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="crypt-sheet__body space-y-6">
        {/* Overview Metadata Bar */}
        <div className="crypt-well grid grid-cols-2 sm:grid-cols-4 gap-3 p-3.5 text-[var(--fg-parchment)]">
          <div>
            <span className="text-[var(--fg-ash)] text-xs block">
              Base SHA
            </span>
            <span
              data-testid="cert-base-sha"
              className="font-semibold text-[var(--fg-bone)]"
            >
              {certificate.baseSha ? certificate.baseSha.slice(0, 7) : "-"}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)] text-xs block">
              Language
            </span>
            <span className="font-semibold text-[var(--fg-bone)]">
              {certificate.primaryLanguage}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)] text-xs block">
              Package Manager
            </span>
            <span className="font-semibold text-[var(--fg-bone)]">
              {certificate.packageManager}
            </span>
          </div>
          <div>
            <span className="text-[var(--fg-ash)] text-xs block">
              Baseline Verdict
            </span>
            <span
              className={`inline-flex items-center gap-1.5 font-semibold ${
                isHealthy
                  ? "text-[var(--state-risen-fg)]"
                  : "text-[var(--state-fail-fg)]"
              }`}
            >
              <StateGlyph family={isHealthy ? "risen" : "fail"} />
              <span>
                {isHealthy
                  ? "Passed all tests"
                  : "Baseline failures detected"}
              </span>
            </span>
          </div>
        </div>

        {/* Install failure is the primary finding; build and test never ran.
            One banner carries the whole failure story: chips, first error lines
            (clamped, with the full output behind a disclosure) and one receipt. */}
        {installFailed && (
          <div
            data-testid="install-failure-primary"
            className="crypt-notice crypt-notice--fail text-[var(--fg-parchment)] pb-4"
          >
            <StateGlyph family="fail" />
            <div className="space-y-2 min-w-0 flex-1">
              <div className="font-semibold text-sm text-[var(--fg-bone)]">
                Install failed. This is the primary finding.
              </div>
              <p className="text-xs text-[var(--state-fail-fg)] leading-relaxed">
                Because install failed, the build and test steps were not run.
                They are marked &ldquo;Not run&rdquo; below.
              </p>

              {failureClassChips.length > 0 && (
                <div className="flex flex-wrap gap-2">{failureClassChips}</div>
              )}

              {primaryErrorLines.length > 0 && (
                <ClampedReceipt lines={primaryErrorLines} />
              )}

              {primaryFailure && (primaryFailure.ref || primaryFailure.excerpt) && (
                <button
                  type="button"
                  onClick={() => openFailureReceipt(primaryFailure)}
                  className="crypt-btn-ghost crypt-btn-sm text-xs"
                >
                  View receipt
                </button>
              )}
            </div>
          </div>
        )}

        {/* Table of Baseline Commands (Requirement 35.13) */}
        <div className="space-y-2.5">
          <h4 className="text-xs font-semibold text-[var(--fg-bone)] uppercase tracking-wider">
            Baseline Execution Steps
          </h4>
          <div className="crypt-panel overflow-x-auto">
            <table
              data-testid="death-certificate-table"
              className="crypt-table text-left"
            >
              <thead>
                <tr className="bg-[var(--bg-recessed)] text-[var(--fg-ash)] text-xs uppercase tracking-wider">
                  <th className="py-2.5 px-3 font-semibold">Step</th>
                  <th className="py-2.5 px-3 font-semibold">Command</th>
                  <th className="py-2.5 px-3 font-semibold">Status</th>
                  <th className="py-2.5 px-3 font-semibold">Exit Code</th>
                  <th className="py-2.5 px-3 font-semibold">Notes</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, idx) => {
                  const display = displayStatusForRow(r);
                  const isStepPassed = display.tone === "emerald";
                  const isStepFailed = display.tone === "crimson";
                  const isNoTestsFound = display.label.startsWith(
                    "No tests found"
                  );
                  const statusLabel = display.label;
                  const noteText = r.ruleId
                    ? `Rule ${r.ruleId}${r.reason ? ` (${r.reason})` : ""}`
                    : r.reason ||
                      (installFailed &&
                      (r.step === "build" || r.step === "test")
                        ? "Skipped after install failure"
                        : "-");

                  return (
                    <tr
                      key={`${r.step}-${idx}`}
                      data-testid={`cert-row-${r.step}`}
                      data-status={display.notRun ? "not run" : r.status}
                      className="hover:bg-[var(--bg-slab-hover)] transition-colors"
                    >
                      <td className="py-2.5 px-3 font-semibold uppercase text-xs text-[var(--fg-parchment)]">
                        {r.step}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-xs text-[var(--fg-bone)]">
                        <code>{r.command}</code>
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusPill
                          tone={
                            isStepPassed
                              ? "emerald"
                              : isStepFailed
                              ? "crimson"
                              : isNoTestsFound
                              ? "amber"
                              : "neutral"
                          }
                          label={statusLabel}
                        />
                      </td>
                      <td className="py-2.5 px-3 text-[var(--fg-ash)] text-xs font-mono tabular-nums">
                        {r.exitCode !== undefined && r.exitCode !== null
                          ? r.exitCode
                          : "-"}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-xs ${
                          display.notRun && r.reason
                            ? "text-[var(--fg-parchment)]"
                            : "text-[var(--fg-ash)]"
                        }`}
                      >
                        {noteText}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Failure Classification Section (non-install failures; the install
            failure folds its chips into the single banner above). */}
        {!isHealthy && !installFailed && failureClasses.length > 0 && (
          <div className="crypt-notice crypt-notice--fail flex-col space-y-3 text-[var(--fg-parchment)]">
            <div className="flex items-center gap-2">
              <StateGlyph family="fail" />
              <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--state-fail-fg)]">
                Diagnosed Failure Classes ({failureClasses.length})
              </h4>
            </div>
            {failureClassChips.length > 0 && (
              <div className="flex flex-wrap gap-2">{failureClassChips}</div>
            )}
            {failures.length > 0 && (
              <div className="w-full space-y-3 pt-2 border-t border-[var(--crimson-seal-border)]">
                {failures.map((f, i) => {
                  const excerptLines = f.excerpt
                    ? f.excerpt.split(/\r?\n/)
                    : [];
                  return (
                    <div key={i} className="text-xs space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-semibold text-[var(--state-fail-fg)]">
                            [{f.step}] {f.class}:
                          </span>
                          <span className="text-[var(--fg-bone)]">
                            {f.message}
                          </span>
                          {f.ref && (
                            <code className="px-1.5 py-0.5 rounded-[var(--radius-tag)] bg-[var(--bg-recessed)] border border-[var(--border-hairline)] text-xs text-[var(--state-wait-fg)]">
                              {f.ref}
                            </code>
                          )}
                        </div>
                        {(f.ref || f.excerpt) && (
                          <button
                            type="button"
                            onClick={() => openFailureReceipt(f)}
                            className="crypt-btn-ghost crypt-btn-sm text-xs"
                          >
                            View receipt
                          </button>
                        )}
                      </div>
                      {excerptLines.length > 0 && (
                        <ClampedReceipt lines={excerptLines} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Requirement 35.14: Healthy repository state */}
        {isHealthy && (
          <div
            data-testid="healthy-repo-banner"
            className="crypt-notice crypt-notice--risen flex-col space-y-3 text-[var(--fg-parchment)]"
          >
            <div className="flex items-start gap-2.5">
              <StateGlyph family="risen" />
              <div className="space-y-1">
                <div className="font-semibold text-sm text-[var(--fg-bone)]">
                  This repository installs, builds and passes its tests today.
                </div>
                <p className="text-xs text-[var(--fg-parchment)] leading-relaxed">
                  All baseline steps succeeded cleanly on current runtimes. You
                  may proceed to plan modernizations anyway, or stop the run
                  here.
                </p>
              </div>
            </div>
            {!stopped ? (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={handleNavigatePact}
                  data-testid="plan-modernization-button"
                  disabled={!canOpenPact}
                  title={
                    canOpenPact
                      ? undefined
                      : "Start a live Exhume to get a Pact for this repository."
                  }
                  className="crypt-btn-primary text-xs"
                >
                  Plan modernization anyway
                </button>
                <button
                  type="button"
                  onClick={handleStop}
                  disabled={stopping}
                  data-testid="stop-here-button"
                  className="crypt-btn-ghost text-xs"
                >
                  {stopping ? "Stopping..." : "Stop here"}
                </button>
              </div>
            ) : (
              <div className="text-xs text-[var(--fg-ash)]">
                Run stopped here. Baseline health confirmed.
              </div>
            )}
            {stopError && (
              <p className="crypt-enter text-xs text-[var(--state-fail-fg)]" role="alert">
                {stopError}
              </p>
            )}
          </div>
        )}

        {/* Requirement 35.13 & 35.19: Action to Ask the Necromancer for a Pact */}
        {!isHealthy && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-4 border-t border-[var(--border-hairline)]">
            <div>
              <button
                type="button"
                onClick={handleNavigatePact}
                data-testid="ask-pact-button"
                disabled={!canOpenPact}
                title={
                  canOpenPact
                    ? undefined
                    : "Start a live Exhume to get a Pact for this repository."
                }
                className="crypt-btn-primary text-xs"
              >
                <StateGlyph family="kiro" variant="spec" className="text-white" />
                <span>Ask the Necromancer for a Pact</span>
              </button>
            </div>

            {/* Export Downloads */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDownloadJson}
                data-testid="download-cert-json"
                className="crypt-btn-ghost crypt-btn-sm text-xs"
              >
                Export JSON
              </button>
              <button
                type="button"
                onClick={handleDownloadMarkdown}
                data-testid="download-cert-md"
                className="crypt-btn-ghost crypt-btn-sm text-xs"
              >
                Export Markdown
              </button>
            </div>
          </div>
        )}

        {downloadNotice && (
          <div className="crypt-enter text-xs text-[var(--state-risen-fg)] font-mono">
            {downloadNotice}
          </div>
        )}
      </div>

      {selectedFailureReceipt && (
        <ReceiptViewer
          chip={selectedFailureReceipt}
          sha={certificate.baseSha}
          onClose={() => setSelectedFailureReceipt(null)}
        />
      )}
    </div>
  );
}

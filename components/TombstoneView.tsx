"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import type {
  AutopsyResult,
  SignalChip as SignalChipType,
} from "@/lib/grimoire/autopsy";
import {
  DISCLAIMER,
  VALID_RULE_IDS,
  escapePlainText,
} from "@/lib/grimoire/autopsy";
import { routes } from "@/lib/ui/run-routes";
import { formatGithubResetTime } from "./GateView";
import { SignalRuleGroups } from "./SignalRuleGroups";
import { ReceiptViewer } from "./ReceiptViewer";
import { ExhumeView } from "./ExhumeView";
import { Mascot } from "./ui/Mascot";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { StageActionBar } from "./ui/StageActionBar";
import { GlossedTerm } from "@/components/GlossedTerm";

function NotAvailable({ reason }: { reason: string }) {
  return (
    <span className="crypt-na">
      <span className="crypt-na__word">Not available</span>
      <span className="crypt-na__why">({reason})</span>
    </span>
  );
}

export interface TombstoneErrorInfo {
  code: string;
  message: string;
  lookedFor?: string[];
  filesLookedFor?: string[];
  resetTime?: string;
}

/**
 * Maps an autopsy error code to a plain-English title and explanation.
 * Pure and exported so the state mapping can be unit-tested without a DOM.
 */
export function describeTombstoneError(errorInfo: TombstoneErrorInfo): {
  title: string;
  explanation: string;
} {
  let title = "Autopsy Encountered an Error";
  let explanation = errorInfo.message;

  if (errorInfo.code === "REPO_NOT_FOUND") {
    title = "Repository Not Found";
    explanation =
      "The requested repository was not found or is private. Please ensure the repository is public and accessible on GitHub.";
  } else if (errorInfo.code === "TOO_LARGE") {
    title = "Repository Exceeds Size Limit";
    explanation =
      "The repository exceeds the size limits (maximum 20 MB compressed, 60 MB decompressed, or 2000 entries).";
  } else if (errorInfo.code === "LANGUAGE_UNKNOWN") {
    title = "Unsupported or Unknown Language";
    const filesList = (
      errorInfo.lookedFor ||
      errorInfo.filesLookedFor || [
        "package.json",
        "setup.py",
        "pyproject.toml",
        "requirements.txt",
      ]
    ).join(", ");
    explanation = `No supported programming language was detected in this repository. The Grimoire looked for: ${filesList}.`;
  } else if (errorInfo.code === "RATE_LIMITED") {
    title = "GitHub API Rate Limit Exceeded";
    explanation = `The GitHub API rate limit has been exhausted. Rate limit resets at: ${formatGithubResetTime(
      errorInfo.resetTime
    )}.`;
  }

  return { title, explanation };
}

export interface TombstoneViewProps {
  owner: string;
  repo: string;
  initialAutopsy?: AutopsyResult | null;
  searchParams?: { [key: string]: string | string[] | undefined };
  usesTreeRef?: boolean;
}

export function TombstoneView({
  owner,
  repo,
  initialAutopsy,
  searchParams,
  usesTreeRef: propUsesTreeRef,
}: TombstoneViewProps) {
  const [autopsy, setAutopsy] = useState<AutopsyResult | null>(
    initialAutopsy ?? null
  );
  // Requirement 35.1: While the autopsy request is pending, show a loading state without stage names
  const [loading, setLoading] = useState<boolean>(!initialAutopsy);
  const [errorInfo, setErrorInfo] = useState<{
    code: string;
    message: string;
    lookedFor?: string[];
    filesLookedFor?: string[];
    resetTime?: string;
  } | null>(null);

  const [selectedReceiptChip, setSelectedReceiptChip] =
    useState<SignalChipType | null>(null);

  // Check if input contained /tree/<ref> (Requirement 1.4)
  const rawUrlParam =
    typeof searchParams?.url === "string" ? searchParams.url : "";
  const treeParam = searchParams?.tree ?? searchParams?.ref;
  const isTreeRefParam =
    searchParams?.usesTreeRef === "true" ||
    Boolean(treeParam) ||
    rawUrlParam.includes("/tree/");
  const hasTreeRef = Boolean(propUsesTreeRef || isTreeRefParam);

  // A run started from the Gate arrives here as ?run=<runId>, so the Exhume
  // panel below follows that run instead of offering to start a second one.
  const runParam = searchParams?.run;
  const attachedRunId =
    typeof runParam === "string" && /^[A-Za-z0-9._-]+$/.test(runParam)
      ? runParam
      : undefined;

  // Fetch autopsy if not provided
  useEffect(() => {
    if (initialAutopsy) {
      return;
    }

    let cancelled = false;

    async function loadAutopsy() {
      try {
        setLoading(true);
        setErrorInfo(null);

        const targetUrl = `https://github.com/${owner}/${repo}`;
        const res = await fetch("/api/run-autopsy", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: targetUrl }),
        });

        const data = await res.json();

        if (!cancelled) {
          if (!res.ok || !data.ok) {
            setErrorInfo({
              code: data.code || "AUTOSPY_FAILED",
              message:
                data.message ||
                data.error ||
                "Failed to complete repository autopsy.",
              lookedFor: data.lookedFor || data.filesLookedFor,
              filesLookedFor: data.filesLookedFor,
              resetTime: data.resetTime || data.resetAt,
            });
            setLoading(false);
            return;
          }

          setAutopsy(data);
          setLoading(false);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setErrorInfo({
            code: "NETWORK_ERROR",
            message:
              err instanceof Error
                ? err.message
                : "Network error occurred while fetching autopsy.",
          });
          setLoading(false);
        }
      }
    }

    loadAutopsy();

    return () => {
      cancelled = true;
    };
  }, [owner, repo, initialAutopsy]);

  // Requirement 35.1: Loading state without stage names
  if (loading) {
    return (
      <div
        data-testid="tombstone-loading"
        data-ui-element="tombstone-view"
        data-ui-state="loading"
        className="crypt-headstone has-fog overflow-hidden font-mono space-y-4"
      >
        <div className="crypt-fog" aria-hidden="true" />
        <Mascot role="exhumer" size={56} state="working" className="mx-auto" />
        <h1 className="t-display text-2xl sm:text-3xl md:text-4xl font-bold text-[var(--fg-bone)] break-words">
          {owner}/{repo}
        </h1>
        <p className="text-sm text-[var(--fg-bone)]">
          Conducting autopsy for {owner}/{repo}...
        </p>
        <p className="text-xs text-[var(--fg-ash)]">
          Scanning repository manifest and source signals.
        </p>
      </div>
    );
  }

  // Error States (Requirements 35.3 to 35.6)
  if (errorInfo) {
    const { title: errorTitle, explanation: errorExplanation } =
      describeTombstoneError(errorInfo);

    return (
      <div
        data-testid="tombstone-error"
        data-ui-element="tombstone-view"
        data-ui-state="error"
        className="crypt-enter crypt-panel-engraved p-6 md:p-8 font-mono space-y-4"
      >
        <div className="crypt-notice crypt-notice--fail">
          <StateGlyph family="fail" className="w-5 h-5" />
          <div className="space-y-2 min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusPill tone="crimson" label={errorInfo.code} />
              <h2 className="text-base font-bold text-[var(--fg-bone)]">
                {errorTitle}
              </h2>
            </div>
            <p className="text-xs text-[var(--state-fail-fg)] leading-relaxed">
              {errorExplanation}
            </p>
          </div>
        </div>
        <div className="pt-1 flex flex-wrap gap-3">
          <Link
            href="/"
            transitionTypes={["ritual-back"]}
            className="crypt-btn-ghost crypt-btn-sm text-xs"
          >
            Return to Gate
          </Link>
          {attachedRunId && (
            <Link
              href={routes.run(attachedRunId)}
              transitionTypes={["ritual-forward"]}
              data-testid="tombstone-error-run-link"
              className="crypt-btn-primary crypt-btn-sm text-xs"
            >
              Open your run
            </Link>
          )}
        </div>
        {attachedRunId && (
          <p className="text-xs text-[var(--fg-parchment)]">
            Your live run {attachedRunId} was started and is not affected by
            this autopsy error.
          </p>
        )}
      </div>
    );
  }

  if (!autopsy) {
    return (
      <div
        data-ui-element="tombstone-view"
        data-ui-state="error"
        className="crypt-enter crypt-panel p-8 text-center text-[var(--fg-ash)] font-mono text-sm"
      >
        No autopsy record available.
      </div>
    );
  }

  // Repository name from GitHub API full_name (Requirement 1.8)
  const repoFullName =
    autopsy.fullName || autopsy.full_name || `${owner}/${repo}`;
  const isAlive = autopsy.status === "alive";
  const reasonsList = autopsy.deadReasons || autopsy.reasons || [];

  // Signal chips grouped by rule M1 to M6 (Requirement 5.3)
  const chipsByRule: Record<string, SignalChipType[]> =
    autopsy.signalChips || autopsy.chipsByRule || {};

  const totalSignals = autopsy.chips?.length ?? 0;

  const hasSha =
    typeof autopsy.sha === "string" && autopsy.sha.trim().length > 0;
  const hasBranch =
    typeof autopsy.defaultBranch === "string" &&
    autopsy.defaultBranch.trim().length > 0;
  const hasLastWords =
    typeof autopsy.lastWords === "string" &&
    autopsy.lastWords.trim().length > 0;
  const hasLifespan =
    typeof autopsy.lifespanYears === "number" &&
    !Number.isNaN(autopsy.lifespanYears);
  const githubMetaMissing = !hasSha && !hasLastWords && !hasLifespan;
  const hasYearsDead =
    typeof autopsy.yearsDead === "number" &&
    !Number.isNaN(autopsy.yearsDead) &&
    !(githubMetaMissing && autopsy.yearsDead === 0);
  const hasStars =
    typeof autopsy.stars === "number" &&
    !Number.isNaN(autopsy.stars) &&
    !(githubMetaMissing && autopsy.stars === 0);
  const hasForks =
    typeof autopsy.forks === "number" &&
    !Number.isNaN(autopsy.forks) &&
    !(githubMetaMissing && autopsy.forks === 0);
  const hasLanguages =
    Array.isArray(autopsy.languages) && autopsy.languages.length > 0;
  const hasAsOf =
    typeof autopsy.asOf === "string" && autopsy.asOf.trim().length > 0;

  // Partial state: some manifests could not be read. The autopsy still renders
  // in full, with a clear warning naming the unreadable manifests.
  const partialRecord = autopsy as unknown as {
    partial?: boolean;
    unreadableManifests?: string[];
    unreadable?: string[];
    partialManifests?: string[];
  };
  const unreadableManifests = (
    partialRecord.unreadableManifests ??
    partialRecord.unreadable ??
    partialRecord.partialManifests ??
    []
  ).filter((m): m is string => typeof m === "string" && m.length > 0);
  const isPartial =
    partialRecord.partial === true || unreadableManifests.length > 0;

  return (
    <div
      data-testid="tombstone-view"
      data-ui-element="tombstone-view"
      data-ui-state="ready"
      data-ui-variant={isAlive ? "alive" : "dead"}
      className="crypt-enter space-y-8 font-mono text-[var(--fg-parchment)]"
    >
      <StageActionBar
        testId="tombstone-next-step"
        stepLabel="Step 2 of 5 · Tombstone"
        tone={attachedRunId ? "amber" : "purple"}
        statusText={
          attachedRunId
            ? "Autopsy complete. Follow live Exhume progress below."
            : "Autopsy complete. Inspect signals below, then run Exhume to start repair."
        }
        primaryAction={
          <a
            href="#exhume-section"
            className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
          >
            {attachedRunId ? "Jump to Exhume progress ↓" : "Next: Exhume repo ↓"}
          </a>
        }
        secondaryAction={
          <Link
            href="/replay"
            transitionTypes={["ritual-forward"]}
            className="crypt-btn-ghost crypt-btn-sm rounded-xl whitespace-nowrap"
          >
            Watch Replay
          </Link>
        }
      />

      {/* Ceremonial Arched Headstone Hero */}
      <header className="crypt-headstone has-fog overflow-hidden space-y-5">
        <div className="crypt-fog" aria-hidden="true" />
        <div className="flex flex-col items-center text-center space-y-3 pb-4 border-b border-[var(--border-hairline)]">
          {/* Requirement 1.8: Repository name from GitHub API full_name */}
          <h1
            data-testid="repo-full-name"
            className="t-display text-3xl sm:text-4xl md:text-5xl font-bold text-[var(--fg-bone)] tracking-tight break-words"
          >
            {repoFullName}
          </h1>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <StatusPill
              testId="autopsy-status-badge"
              tone={isAlive ? "emerald" : "crimson"}
              pulse={isAlive}
              label={isAlive ? "Still Breathing" : "Dead"}
            />
            <span className="text-xs text-[var(--fg-ash)] inline-flex flex-wrap items-center gap-1.5 justify-center">
              <span>Commit SHA:</span>
              {hasSha ? (
                <code className="text-[var(--fg-bone)] bg-[var(--bg-recessed)] px-2 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)]">
                  {autopsy.sha.slice(0, 7)}
                </code>
              ) : (
                <NotAvailable reason="commit SHA not reported" />
              )}
              <span>· Branch:</span>
              {hasBranch ? (
                <span className="text-[var(--fg-bone)]">
                  {autopsy.defaultBranch}
                </span>
              ) : (
                <NotAvailable reason="default branch not reported" />
              )}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-[var(--fg-ash)]">
            <GlossedTerm term="Grimoire" /> Rules Checked: M1–M6 ·{" "}
            <span className="text-[var(--fg-bone)] font-semibold tabular-nums">
              {totalSignals} deprecation{" "}
              {totalSignals === 1 ? "signal" : "signals"} on base tree
            </span>
          </span>
          <Link
            href="/"
            transitionTypes={["ritual-back"]}
            className="crypt-btn-ghost crypt-btn-sm text-xs"
          >
            Back to Gate
          </Link>
        </div>
      </header>

      {/* Requirement 1.4 Notice: Default branch head is used when input has /tree/<ref> */}
      {hasTreeRef && (
        <div
          data-testid="tree-ref-notice"
          className="crypt-notice crypt-notice--wait text-xs text-[var(--fg-parchment)] font-mono items-center"
        >
          <StatusPill tone="amber" label="Notice" />
          <span>
            The default-branch head commit is analysed instead of the specified
            /tree/ ref.
          </span>
        </div>
      )}

      {/* Partial autopsy: some manifests could not be read */}
      {isPartial && (
        <div
          data-testid="tombstone-partial-warning"
          className="crypt-notice crypt-notice--wait text-xs text-[var(--fg-parchment)] font-mono flex-col space-y-1.5"
        >
          <div className="flex items-center gap-2.5">
            <StatusPill tone="amber" label="Partial" />
            <span className="font-semibold text-[var(--state-wait-fg)]">
              Some manifests could not be read.
            </span>
          </div>
          {unreadableManifests.length > 0 ? (
            <ul
              data-testid="tombstone-partial-manifests"
              className="list-disc list-inside text-[var(--fg-parchment)] space-y-0.5"
            >
              {unreadableManifests.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          ) : (
            <p className="text-[var(--fg-parchment)]">
              The remaining signals below are still complete for the files that
              could be read.
            </p>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* SECTION A: AUTOPSY CARD (Requirement 35.8, Requirement 5)         */}
      {/* ================================================================= */}
      <section
        data-testid="autopsy-card"
        className="crypt-panel-engraved p-6 space-y-6"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--border-hairline)]">
          <div>
            <span className="text-xs font-semibold text-[var(--fg-ash)] block">
              Section A: Instant Diagnosis
            </span>
            <h2 className="text-lg font-bold text-[var(--fg-bone)] mt-0.5">
              Autopsy Report
            </h2>
          </div>

          <span className="text-xs text-[var(--fg-ash)]">
            Grimoire Rules Checked: M1–M6
          </span>
        </div>

        {/* Diagnosis and Reasons (Requirement 35.2 & 35.8) */}
        <div className="crypt-well p-4 space-y-3">
          <div className="text-xs font-semibold text-[var(--fg-ash)]">
            Diagnosis:
          </div>
          <p
            data-testid="autopsy-cause-text"
            className="text-sm text-[var(--fg-bone)] leading-relaxed"
          >
            {autopsy.cause ||
              (isAlive
                ? "Repository is still breathing; no death criteria triggered."
                : `Repository diagnosed as dead. Reasons: ${reasonsList.join(
                    ", "
                  )}.`)}
          </p>

          {/* Dead reasons or Still breathing checks (Requirement 35.2) */}
          {isAlive ? (
            <div
              data-testid="still-breathing-reasons"
              className="text-xs text-[var(--state-risen-fg)] pt-2.5 border-t border-[var(--border-hairline)] space-y-1.5"
            >
              <p className="font-semibold text-[var(--state-risen-fg)]">
                This repository is still breathing.
              </p>
              <p className="text-[var(--fg-parchment)]">
                Checked: Repository is not archived, active within 24 calendar
                months, and contains no fatal obsolescence signals.
              </p>
              {reasonsList.length > 0 && (
                <ul
                  data-testid="still-breathing-checked-list"
                  className="list-disc list-inside text-[var(--fg-parchment)] space-y-0.5"
                >
                  {reasonsList.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            reasonsList.length > 0 && (
              <div
                data-testid="dead-reasons-list"
                className="text-xs pt-2.5 border-t border-[var(--border-hairline)] flex flex-wrap gap-2 items-center"
              >
                <span className="text-[var(--fg-ash)] text-xs font-semibold">
                  Triggered Criteria:
                </span>
                {reasonsList.map((r) => (
                  <StatusPill key={r} tone="crimson" label={r} />
                ))}
              </div>
            )
          )}
        </div>

        {/* Last Words (Requirement 5.2: plain text with markup escaped) */}
        <div className="space-y-1.5">
          <span className="text-xs font-semibold text-[var(--fg-ash)] block">
            Last Words (Default-Branch Head Commit Message)
          </span>
          <div
            data-testid="last-words-box"
            data-escaped-last-words={
              autopsy.lastWordsEscaped ||
              escapePlainText(autopsy.lastWords || "")
            }
            className="crypt-well p-3.5 border-l-2 border-l-[var(--arcane-amber)] pl-4 text-xs text-[var(--fg-parchment)] font-mono whitespace-pre-wrap break-all"
          >
            {hasLastWords ? (
              `"${autopsy.lastWords}"`
            ) : (
              <NotAvailable reason="no commit message recorded" />
            )}
          </div>
        </div>

        {/* Repository Lifespan, Activity, Stars, Forks, Languages (Requirement 35.8, 40.13) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="crypt-well p-3.5 space-y-1">
            <span className="text-[var(--fg-ash)] text-xs block font-semibold">
              Lifespan
            </span>
            <span
              data-testid="autopsy-lifespan"
              className="font-semibold text-[var(--fg-bone)] block"
            >
              {hasLifespan ? (
                `${autopsy.lifespanYears} years`
              ) : (
                <NotAvailable reason="creation or last-commit date not reported" />
              )}
            </span>
          </div>

          <div className="crypt-well p-3.5 space-y-1">
            <span className="text-[var(--fg-ash)] text-xs block font-semibold">
              Years Dead
            </span>
            <span
              data-testid="autopsy-years-dead"
              className="font-semibold text-[var(--fg-bone)] block"
            >
              {hasYearsDead ? (
                `${autopsy.yearsDead} years dead`
              ) : (
                <NotAvailable reason="last-commit date not reported" />
              )}
            </span>
          </div>

          <div className="crypt-well p-3.5 space-y-1">
            <span className="text-[var(--fg-ash)] text-xs block font-semibold">
              Stars / Forks
            </span>
            <span
              data-testid="autopsy-stars-forks"
              className="font-semibold text-[var(--fg-bone)] block tabular-nums"
            >
              {hasStars && hasForks ? (
                `${autopsy.stars} stars / ${autopsy.forks} forks`
              ) : !hasStars && !hasForks ? (
                <NotAvailable reason="GitHub repository metrics not reported" />
              ) : (
                <>
                  {hasStars ? `${autopsy.stars} stars` : "Not available"} /{" "}
                  {hasForks ? `${autopsy.forks} forks` : "Not available"}
                </>
              )}
            </span>
          </div>

          <div className="crypt-well p-3.5 space-y-1">
            <span className="text-[var(--fg-ash)] text-xs block font-semibold">
              Languages
            </span>
            <span
              data-testid="autopsy-languages"
              className="font-semibold text-[var(--fg-bone)] block break-words"
            >
              {hasLanguages ? (
                autopsy.languages.join(", ")
              ) : (
                <NotAvailable reason="no languages reported" />
              )}
            </span>
          </div>

          {/* asOf timestamp citation (Requirement 40.13) */}
          <div className="col-span-1 sm:col-span-2 lg:col-span-4 text-xs text-[var(--fg-dust)] pt-1">
            Metrics snapshot timestamp (asOf):{" "}
            <span
              data-testid="autopsy-as-of"
              className="text-[var(--fg-ash)]"
            >
              {hasAsOf ? (
                autopsy.asOf
              ) : (
                <NotAvailable reason="snapshot timestamp not reported" />
              )}
            </span>
          </div>
        </div>

        {/* Requirement 5.7: Grimoire Disclaimer */}
        <div
          data-testid="grimoire-disclaimer"
          className="crypt-notice crypt-notice--wait text-[var(--state-wait-fg)] text-xs"
        >
          <StateGlyph family="wait" variant="eye" />
          <span>{DISCLAIMER}</span>
        </div>

        {/* M1-M6 Rule Plaques + Grouped Signal Chips (Requirement 5.3) */}
        <div className="space-y-4 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-[var(--fg-bone)]">
              Signal Chips by Grimoire Rule (M1 to M6)
            </h3>
            <span className="text-xs text-[var(--fg-ash)] tabular-nums">
              Total Signals: {totalSignals}
            </span>
          </div>

          <ul
            data-testid="rule-plaques"
            className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 list-none m-0 p-0"
          >
            {VALID_RULE_IDS.map((ruleId) => {
              const count = chipsByRule[ruleId]?.length ?? 0;
              return (
                <li
                  key={ruleId}
                  data-testid={`rule-plaque-${ruleId}`}
                  className={`grid gap-1.5 p-3 rounded-[var(--radius-well)] border text-center ${
                    count > 0
                      ? "bg-[var(--crimson-seal-dim)] border-[var(--crimson-seal-border)]"
                      : "bg-[var(--bg-crypt)] border-[var(--border-hairline)]"
                  }`}
                >
                  <span className="text-base font-bold font-mono text-[var(--fg-bone)]">
                    {ruleId}
                  </span>
                  {count > 0 ? (
                    <span className="inline-flex items-center justify-center gap-1 text-xs font-semibold text-[var(--state-fail-fg)] tabular-nums">
                      <StateGlyph family="fail" />
                      <span>
                        {count} {count === 1 ? "signal" : "signals"}
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center justify-center gap-1 text-xs text-[var(--fg-ash)]">
                      <StateGlyph family="idle" variant="dash" />
                      <span>None recorded</span>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>

          <SignalRuleGroups
            chipsByRule={chipsByRule}
            ruleIds={VALID_RULE_IDS}
            sha={autopsy.sha}
            onOpenReceipt={(c) => setSelectedReceiptChip(c as SignalChipType)}
          />
        </div>
      </section>

      {/* ================================================================= */}
      {/* SECTION B: EXHUME & DEATH CERTIFICATE (Requirement 35.9 - 35.19)  */}
      {/* ================================================================= */}
      <ExhumeView
        repoUrl={`https://github.com/${owner}/${repo}`}
        sha={autopsy.sha}
        initialRunId={attachedRunId}
      />

      {/* Source Receipt Viewer Modal (Requirement 5.5) */}
      {selectedReceiptChip && (
        <ReceiptViewer
          chip={selectedReceiptChip}
          sha={autopsy.sha}
          onClose={() => setSelectedReceiptChip(null)}
        />
      )}
    </div>
  );
}

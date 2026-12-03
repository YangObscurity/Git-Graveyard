"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { parseRepoInput } from "@/lib/grimoire/normalize";
import { GATE_FOOTER } from "@/lib/copy/glossary";
import { startRun } from "@/lib/ui/api";
import { rememberInviteCode } from "@/lib/ui/invite-session";
import { routes } from "@/lib/ui/run-routes";
import { HealthBadge } from "./HealthBadge";
import { RecentRuns } from "./RecentRuns";
import { Mascot } from "./ui/Mascot";
import { SealBadge } from "./ui/SealBadge";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { GlossedTerm } from "@/components/GlossedTerm";

/**
 * Formats a GitHub rate-limit reset value (ISO timestamp or epoch seconds or
 * milliseconds) as an explicit UTC `HH:MM UTC` clock string so the server and
 * client render the same value deterministically. When the value is missing,
 * empty, the literal "not reported", or cannot be parsed, it returns a plain
 * "The reset time was not reported." sentence so nothing is invented.
 */
export function formatGithubResetTime(resetAt?: string | number | null): string {
  const notReported = "The reset time was not reported.";
  if (resetAt === null || resetAt === undefined) {
    return notReported;
  }
  if (typeof resetAt === "string") {
    const trimmed = resetAt.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "not reported") {
      return notReported;
    }
  }
  let date: Date;
  if (typeof resetAt === "number") {
    // Epoch seconds vs milliseconds.
    const ms = resetAt < 1e12 ? resetAt * 1000 : resetAt;
    date = new Date(ms);
  } else {
    const asNumber = Number(resetAt);
    if (!Number.isNaN(asNumber) && resetAt.trim() !== "") {
      const ms = asNumber < 1e12 ? asNumber * 1000 : asNumber;
      date = new Date(ms);
    } else {
      date = new Date(resetAt);
    }
  }
  if (Number.isNaN(date.getTime())) {
    return notReported;
  }
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} UTC`;
}

/**
 * Plain-English message for a refused invite code. Each refusal reason gets its
 * own sentence so the visitor knows exactly what to do next. Falls back to the
 * server-provided message for codes we do not recognise.
 */
export function describeInviteCodeError(
  code: string | undefined,
  fallback: string
): string {
  const normalized = (code ?? "").toUpperCase();
  if (
    normalized === "INVALID_INVITE_CODE" ||
    normalized === "INVALID_CODE" ||
    normalized === "WRONG"
  ) {
    return "That invite code is not valid. Check the code and try again.";
  }
  if (
    normalized === "EXPIRED_INVITE_CODE" ||
    normalized === "EXPIRED_CODE" ||
    normalized === "EXPIRED"
  ) {
    return "That invite code has expired. Ask the owner for a new code.";
  }
  if (
    normalized === "REVOKED_INVITE_CODE" ||
    normalized === "REVOKED_CODE" ||
    normalized === "REVOKED"
  ) {
    return "That invite code has been revoked by the owner. Ask the owner for a new code.";
  }
  if (
    normalized === "RUN_LIMIT_REACHED" ||
    normalized === "EXHAUSTED_CODE" ||
    normalized === "USED_UP"
  ) {
    return "That invite code has no remaining runs. Ask the owner for a new code.";
  }
  return fallback;
}

/**
 * Computes the SealBadge lifecycle state for the Gate's primary Start Live Run
 * seal. The seal breaks open ("unsealing") only when the repository URL parses
 * cleanly, an invite code is present, and live runs are neither paused nor
 * unavailable. A paused/unavailable Gate, or a partially filled / cleared form,
 * shows the seal closing ("sealing"). An untouched form stays "sealed".
 */
export function computeGateSealState(
  repoUrl: string,
  inviteCode: string,
  opts: { paused?: boolean; unavailable?: boolean } = {}
): "sealed" | "unsealing" | "sealing" {
  const parsedClean = parseRepoInput(repoUrl).ok;
  const hasInvite = inviteCode.trim().length > 0;
  const blocked = Boolean(opts.paused || opts.unavailable);
  if (blocked) return "sealing";
  if (parsedClean && hasInvite) return "unsealing";
  if (repoUrl.length > 0 || inviteCode.length > 0) return "sealing";
  return "sealed";
}

export function GateView() {
  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    // Graceful fallback for non-Next App Router test environments
    router = null;
  }

  const [repoUrl, setRepoUrl] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [showInviteCode, setShowInviteCode] = useState(false);
  const [commitSha, setCommitSha] = useState("");
  const repoInputRef = React.useRef<HTMLInputElement | null>(null);
  const diagnoseBtnRef = React.useRef<HTMLButtonElement | null>(null);

  const [healthStatus, setHealthStatus] = useState<string | null>(null);
  const [queueLength, setQueueLength] = useState<number>(0);
  const [badgeText, setBadgeText] = useState<string | null>(null);
  const [healthLoading, setHealthLoading] = useState<boolean>(true);

  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [queuedRunId, setQueuedRunId] = useState<string | null>(null);
  const [queuedExhumeUrl, setQueuedExhumeUrl] = useState<string | null>(null);
  // Which suggested repository card is currently applied to the input, and a
  // brief highlight flag when a suggestion populates the field.
  const [selectedSuggestion, setSelectedSuggestion] = useState<string | null>(
    null
  );
  const [suggestionFlash, setSuggestionFlash] = useState<boolean>(false);
  const suggestionFlashTimer = React.useRef<ReturnType<typeof setTimeout> | null>(
    null
  );

  // Clear the suggestion highlight timer on unmount.
  React.useEffect(() => {
    return () => {
      if (suggestionFlashTimer.current) {
        clearTimeout(suggestionFlashTimer.current);
      }
    };
  }, []);

  // Poll/fetch health status
  useEffect(() => {
    let cancelled = false;

    async function fetchHealth() {
      try {
        setHealthLoading(true);
        const res = await fetch("/api/health");
        if (!res.ok) {
          if (!cancelled) {
            setHealthStatus("unavailable");
            setBadgeText("Live runs: unavailable");
            setHealthLoading(false);
          }
          return;
        }
        const data = await res.json();
        if (!cancelled) {
          const status = data.status || data.liveRunStatus || "unavailable";
          const qLength =
            typeof data.queueLength === "number" ? data.queueLength : 0;
          const text =
            data.badgeText ||
            (status === "open"
              ? "Live runs: open"
              : status === "queue length" || qLength > 0
              ? `Live runs: queue is ${qLength} long`
              : status === "paused by owner" || status === "paused"
              ? "Live runs: paused by the owner"
              : "Live runs: unavailable");
          setHealthStatus(status);
          setQueueLength(qLength);
          setBadgeText(text);
          setHealthLoading(false);
        }
      } catch {
        if (!cancelled) {
          setHealthStatus("unavailable");
          setBadgeText("Live runs: unavailable");
          setHealthLoading(false);
        }
      }
    }

    fetchHealth();
    return () => {
      cancelled = true;
    };
  }, []);

  const isPaused =
    healthStatus === "paused by owner" ||
    healthStatus === "paused" ||
    badgeText === "Live runs: paused by the owner";
  const isUnavailable =
    healthStatus === "unavailable" ||
    badgeText === "Live runs: unavailable";

  /**
   * One-click repository suggestions. Clicking one fills the URL field and
   * focuses the Diagnose button; it never starts a run by itself. Recorded-run
   * reasons reflect their saved evidence; unrecorded suggestions carry no
   * invented dates or counts.
   */
  const SUGGESTED_REPOS: ReadonlyArray<{ url: string; label: string; reason: string }> = [
    {
      url: "https://github.com/opendoor-labs/pyfin",
      label: "opendoor-labs/pyfin",
      reason: "Python 2 era: numpy 1.8 will not install on Python 3.12",
    },
    {
      url: "https://github.com/paypal/gnomon",
      label: "paypal/gnomon",
      reason: "npm test crashes on Node 22",
    },
    {
      url: "https://github.com/floatdrop/gulp-plumber",
      label: "floatdrop/gulp-plumber",
      reason: "primordials is not defined on Node 22",
    },
    {
      url: "https://github.com/nlhepler/pydot",
      label: "nlhepler/pydot",
      reason: "Legacy Python repository — click Diagnose to inspect live",
    },
  ];

  function applySuggestion(url: string) {
    setRepoUrl(url);
    setFormError(null);
    setFormSuccess(null);
    setSelectedSuggestion(url);
    setSuggestionFlash(true);
    if (suggestionFlashTimer.current) {
      clearTimeout(suggestionFlashTimer.current);
    }
    suggestionFlashTimer.current = setTimeout(() => {
      setSuggestionFlash(false);
    }, 700);
    // Focus the Diagnose button so the visitor can run the autopsy in one more
    // keystroke; this never starts a run.
    requestAnimationFrame(() => {
      diagnoseBtnRef.current?.focus();
    });
  }

  function pushWithTransition(target: string) {
    if (!router) return;
    try {
      // Next App Router accepts a transitionTypes option; guard for mock routers
      // that only accept a single argument.
      (
        router as unknown as {
          push(url: string, opts?: { transitionTypes?: string[] }): void;
        }
      ).push(target, { transitionTypes: ["ritual-forward"] });
    } catch {
      router.push(target);
    }
  }

  function handleAutopsy(e?: React.FormEvent) {
    if (e) {
      e.preventDefault();
    }
    setFormError(null);
    setFormSuccess(null);

    const parsed = parseRepoInput(repoUrl);
    if (!parsed.ok) {
      setFormError(
        "Invalid repository URL. Accepted URL forms include: https://github.com/owner/repo, github.com/owner/repo, or git@github.com:owner/repo (optionally with .git, tree, or blob paths)."
      );
      return;
    }

    const targetUrl = routes.tomb(parsed.owner, parsed.repo);
    if (router) {
      pushWithTransition(targetUrl);
    } else if (typeof window !== "undefined") {
      window.location.href = targetUrl;
    }
  }

  async function handleStartRun(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);
    setQueuedRunId(null);
    setQueuedExhumeUrl(null);

    // 1. Validate repository URL (Requirement 34.6)
    const parsed = parseRepoInput(repoUrl);
    if (!parsed.ok) {
      setFormError(
        "Invalid repository URL. Accepted URL forms include: https://github.com/owner/repo, github.com/owner/repo, or git@github.com:owner/repo (optionally with .git, tree, or blob paths)."
      );
      return;
    }

    // 2. Validate invite code
    const cleanCode = inviteCode.trim();
    if (!cleanCode) {
      setFormError("An invite code is required to start a live run.");
      return;
    }

    // 3. Submit request to POST /api/start-run (Requirement 34.11).
    // Requirement 34.7: each refusal has its own message (lib/ui/api.ts).
    setSubmitting(true);
    const result = await startRun({
      url: repoUrl,
      sha: commitSha,
      inviteCode: cleanCode,
    });
    setSubmitting(false);

    if (!result.ok) {
      // Requirement 34.7: each refusal has its own message. Invite-code
      // refusals get a distinct sentence per reason; a GitHub rate limit shows
      // the formatted reset time.
      if (result.code === "RATE_LIMITED") {
        const match = result.message.match(/Reset time:\s*(.+?)\.\s*Try again/);
        const rawReset = match ? match[1] : undefined;
        setFormError(
          `GitHub rate limit exceeded. It resets at ${formatGithubResetTime(
            rawReset
          )}. Try again after it resets.`
        );
        return;
      }
      setFormError(describeInviteCodeError(result.code, result.message));
      return;
    }

    rememberInviteCode(result.runId, cleanCode);
    const exhumeUrl = `${routes.tomb(parsed.owner, parsed.repo)}?run=${encodeURIComponent(result.runId)}`;
    setQueuedRunId(result.runId);
    setQueuedExhumeUrl(exhumeUrl);
    setFormSuccess(
      typeof result.queuePosition === "number"
        ? `Run queued. Run ID: ${result.runId}. Queue position: ${result.queuePosition}.`
        : `Run queued. Run ID: ${result.runId}.`
    );
    // The Tombstone shows the Exhume of this run as it happens.
    if (router) {
      pushWithTransition(exhumeUrl);
    }
  }

  const gateUiState = submitting ? "submitting" : formError ? "invalid" : "idle";
  const isLiveRunDisabled =
    submitting || isPaused || (isUnavailable && !healthLoading);
  const isUrlError = Boolean(
    formError && formError.toLowerCase().includes("repository url")
  );
  const isInviteError = Boolean(
    formError && formError.toLowerCase().includes("invite code")
  );

  const sealState = computeGateSealState(repoUrl, inviteCode, {
    paused: isPaused,
    unavailable: isUnavailable && !healthLoading,
  });

  return (
    <div
      data-testid="gate-view"
      data-ui-element="gate-view"
      data-ui-state={gateUiState}
      className="flex flex-col min-h-full space-y-6 font-mono"
    >
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Hero + Status Notices + Repository Inscription Altar Form */}
        <div className="lg:col-span-7 space-y-5">
          {/* Compact Hero Header with Ambient Fog, Necromancer Mascot, and Health Badge */}
          <header className="has-fog relative overflow-hidden rounded-[var(--radius-slab)] px-1 py-2 space-y-3">
            <div className="crypt-fog" aria-hidden="true" />
            <div className="flex flex-wrap items-center gap-4">
              <Mascot role="necromancer" size={76} />
              <div className="space-y-1.5 min-w-0">
                <h1 className="t-display text-3xl sm:text-4xl md:text-5xl font-bold tracking-tight text-[var(--fg-bone)]">
                  Git-Graveyard
                </h1>
                <p className="text-sm text-[var(--fg-parchment)] max-w-xl leading-relaxed">
                  Resurrection engine for abandoned GitHub repositories.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <HealthBadge
                status={healthStatus ?? undefined}
                queueLength={queueLength}
                badgeText={badgeText ?? undefined}
                loading={healthLoading}
              />
            </div>
          </header>

          {/* Explanation Notice when paused or unavailable */}
          {isPaused && (
            <section
              data-testid="status-explanation-paused"
              className="crypt-notice crypt-notice--wait text-sm"
            >
              <StateGlyph family="wait" variant="hourglass" />
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-2">
                  <StatusPill tone="amber" label="Notice: Live runs paused" />
                </div>
                <p className="text-xs text-[var(--state-wait-fg)] leading-relaxed">
                  Live runs are currently paused by the owner. Exhume is
                  disabled, but repository autopsy is still available.
                </p>
              </div>
            </section>
          )}

          {isUnavailable && !healthLoading && (
            <section
              data-testid="status-explanation-unavailable"
              className="crypt-notice crypt-notice--fail text-sm"
            >
              <StateGlyph family="fail" variant="seal-broken" />
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-2">
                  <StatusPill
                    tone="crimson"
                    label="Notice: Live runs unavailable"
                  />
                </div>
                <p className="text-xs text-[var(--state-fail-fg)] leading-relaxed">
                  Live runs are currently unavailable. Exhume is disabled, but
                  repository autopsy is still available.
                </p>
              </div>
            </section>
          )}

          {/* Repository Inscription Altar (URL Form Section) */}
          <section className="crypt-panel-engraved p-5 md:p-6 space-y-5">
            <div className="space-y-1 pb-3 border-b border-[var(--border-hairline)]">
              <h2 className="text-2xl font-bold text-[var(--fg-bone)]">
                Resurrect or Diagnose a Repository
              </h2>
              <p className="text-xs text-[var(--fg-ash)]">
                Provide a GitHub repository address to inspect its autopsy or
                start a live resurrection run.
              </p>
            </div>

            <form onSubmit={handleStartRun} className="space-y-4">
              <div className="crypt-field">
                <label
                  htmlFor="repo-url-input"
                  className="block text-xs font-semibold text-[var(--fg-parchment)]"
                >
                  Repository URL
                </label>
                <div className="crypt-input-group">
                  <span
                    aria-hidden="true"
                    className="crypt-input-group__prefix"
                  >
                    git://
                  </span>
                  <input
                    id="repo-url-input"
                    data-testid="repo-url-input"
                    ref={repoInputRef}
                    type="text"
                    value={repoUrl}
                    onChange={(e) => {
                      const next = e.target.value;
                      setRepoUrl(next);
                      // Clear the applied-suggestion highlight once the visitor
                      // edits the field away from the suggestion they applied, so
                      // aria-pressed and the highlighted border never go stale.
                      if (selectedSuggestion && next !== selectedSuggestion) {
                        setSelectedSuggestion(null);
                      }
                    }}
                    aria-invalid={isUrlError || undefined}
                    aria-describedby={formError ? "gate-form-error" : undefined}
                    placeholder="https://github.com/owner/repo"
                    className={`crypt-input transition-shadow duration-300 motion-reduce:transition-none ${
                      suggestionFlash
                        ? "ring-2 ring-[var(--focus-ring)] ring-offset-1 ring-offset-[var(--bg-crypt)]"
                        : ""
                    }`}
                  />
                </div>
              </div>

              {/* One-click repository suggestions (fills the field, never starts a run) */}
              <div
                data-testid="gate-suggestions"
                className="space-y-2"
                aria-label="Try a dead repository"
              >
                <p className="text-xs font-semibold text-[var(--fg-parchment)]">
                  Try a dead repository
                </p>
                <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {SUGGESTED_REPOS.map((s) => {
                    const isSelected = selectedSuggestion === s.url;
                    return (
                      <li key={s.url}>
                        <button
                          type="button"
                          data-testid={`gate-suggestion-${s.label}`}
                          aria-pressed={isSelected}
                          onClick={() => applySuggestion(s.url)}
                          className={`w-full text-left crypt-well rounded-xl px-3 py-2 border transition-all duration-200 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] cursor-pointer ${
                            isSelected
                              ? "border-[var(--kiro-purple)] bg-[var(--bg-slab-hover)] shadow-sm"
                              : "border-[var(--border-hairline)] hover:border-[var(--kiro-purple)]"
                          }`}
                        >
                          <span
                            title={s.label}
                            className="block font-mono text-xs font-semibold text-bone truncate"
                          >
                            {s.label}
                          </span>
                          <span
                            title={s.reason}
                            className="block text-xs text-[var(--fg-ash)] mt-0.5 line-clamp-1"
                          >
                            {s.reason}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                <div className="crypt-field flex-1 min-w-0">
                  <label
                    htmlFor="invite-code-input"
                    className="block text-xs font-semibold text-[var(--fg-parchment)]"
                  >
                    Invite Code (required for live runs)
                  </label>
                  <div className="flex items-stretch gap-2">
                    <input
                      id="invite-code-input"
                      data-testid="invite-code-input"
                      type={showInviteCode ? "text" : "password"}
                      autoComplete="off"
                      value={inviteCode}
                      onChange={(e) => setInviteCode(e.target.value)}
                      aria-invalid={isInviteError || undefined}
                      aria-describedby={formError ? "gate-form-error" : undefined}
                      placeholder="Enter invite code"
                      className="crypt-input flex-1 min-w-0"
                    />
                    <button
                      type="button"
                      data-testid="invite-code-toggle"
                      aria-pressed={showInviteCode}
                      aria-controls="invite-code-input"
                      aria-label={showInviteCode ? "Hide invite code" : "Show invite code"}
                      onClick={() => setShowInviteCode((prev) => !prev)}
                      className="crypt-btn-ghost px-3 rounded text-xs font-semibold shrink-0"
                    >
                      {showInviteCode ? "Hide" : "Show"}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isLiveRunDisabled}
                  data-testid="submit-start-run"
                  className="crypt-btn-primary h-12 px-6 text-xs shrink-0 whitespace-nowrap"
                >
                  <SealBadge
                    variant={isPaused || (isUnavailable && !healthLoading) ? "shield" : "check"}
                    size={16}
                    sealState={sealState}
                  />
                  {submitting && (
                    <span
                      aria-hidden="true"
                      className="inline-block w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin motion-reduce:animate-none"
                    />
                  )}
                  <span>{submitting ? "Submitting..." : "Start Live Run"}</span>
                </button>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                <div className="crypt-field flex-1 min-w-0">
                  <label
                    htmlFor="commit-sha-input"
                    className="block text-xs font-semibold text-[var(--fg-parchment)]"
                  >
                    Commit SHA (optional, defaults to HEAD)
                  </label>
                  <input
                    id="commit-sha-input"
                    data-testid="commit-sha-input"
                    type="text"
                    value={commitSha}
                    onChange={(e) => setCommitSha(e.target.value)}
                    placeholder="HEAD"
                    className="crypt-input"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleAutopsy}
                  ref={diagnoseBtnRef}
                  data-testid="submit-diagnose-autopsy"
                  className="crypt-btn-ghost h-11 px-4 text-xs shrink-0 whitespace-nowrap"
                >
                  <StateGlyph family="idle" variant="eye" />
                  <span>Diagnose (Autopsy)</span>
                </button>
              </div>

              {/* Error and Success Notices */}
              {formError && (
                <div
                  id="gate-form-error"
                  role="alert"
                  data-testid="form-error-message"
                  className="crypt-enter crypt-notice crypt-notice--fail text-[var(--state-fail-fg)] text-xs font-mono"
                >
                  <StateGlyph family="fail" />
                  <span>{formError}</span>
                </div>
              )}

              {formSuccess && (
                <div
                  role="status"
                  data-testid="form-success-message"
                  className="crypt-enter crypt-notice crypt-notice--risen text-[var(--state-risen-fg)] text-xs font-mono"
                >
                  <StateGlyph family="risen" />
                  <div className="space-y-1.5 min-w-0">
                    <p>{formSuccess}</p>
                    {queuedRunId && (
                      <div className="pt-1 flex flex-wrap gap-x-4 gap-y-1">
                        {queuedExhumeUrl && (
                          <Link
                            href={queuedExhumeUrl}
                            transitionTypes={["ritual-forward"]}
                            data-testid="queued-run-exhume-link"
                            className="underline text-[var(--fg-bone)] hover:text-[var(--state-risen-fg)]"
                          >
                            Watch the Exhume
                          </Link>
                        )}
                        <Link
                          href={routes.run(queuedRunId)}
                          transitionTypes={["ritual-forward"]}
                          data-testid="queued-run-link"
                          className="underline text-[var(--fg-bone)] hover:text-[var(--state-risen-fg)]"
                        >
                          Open the run
                        </Link>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </form>
          </section>
        </div>

        {/* Right Column: Recent Recorded Runs + Product Overview Cards */}
        <aside className="lg:col-span-5 space-y-5">
          {/* Recent Runs Section */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-[var(--fg-bone)]">
                Recent Recorded Runs
              </h2>
              <Link
                href={routes.history()}
                transitionTypes={["ritual-forward"]}
                className="text-xs text-[var(--fg-parchment)] hover:text-[var(--fg-bone)] underline underline-offset-4 transition-colors"
              >
                View all history
              </Link>
            </div>
            <RecentRuns limit={5} />
          </section>

          {/* Product Overview Section */}
          <section className="grid grid-cols-1 gap-4 text-xs text-[var(--fg-parchment)]">
            <div className="crypt-panel p-5 space-y-2.5 overflow-hidden">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg-bone)] inline-flex items-center gap-2">
                  <StateGlyph family="idle" variant="eye" />
                  <span>Instant Autopsy</span>
                </h2>
                <StatusPill
                  tone="neutral"
                  label="Static"
                  icon={<StateGlyph family="idle" variant="eye" />}
                />
              </div>
              <p className="leading-relaxed text-[var(--fg-ash)]">
                <GlossedTerm term="Grimoire" /> rule engine scans manifests and ASTs for fatal
                obsolescence (Python 2 syntax, deprecated requests library,
                Webpack 2 configurations) without executing repository code.
              </p>
            </div>
            <div className="kiro-panel p-5 space-y-3 overflow-hidden">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg-bone)] inline-flex items-center gap-2">
                  <StateGlyph family="kiro" variant="session" />
                  <span>Live Resurrection</span>
                </h2>
                <StatusPill
                  tone="violet"
                  label="Sandbox"
                  icon={<StateGlyph family="kiro" variant="session" />}
                />
              </div>
              <p className="leading-relaxed text-[var(--fg-parchment)]">
                With an invite code, <GlossedTerm term="Skeleton">Skeletons</GlossedTerm> run in isolated sandboxes to
                update dependencies, apply syntax patches, and restore passing
                build and test suites.
              </p>
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <Mascot role="planner" size={48} />
                <Mascot role="bonesetter" size={48} />
                <Mascot role="soul-stitcher" size={48} />
                <Mascot role="warden" size={48} />
                <Mascot role="scribe" size={48} />
              </div>
            </div>
          </section>
        </aside>
      </div>

      {/* Footer in every Gate state */}
      <footer
        data-testid="gate-footer"
        className="mt-auto pt-3 pb-4 text-center text-xs text-[var(--fg-ash)] space-y-3"
      >
        <hr aria-hidden="true" className="border-0 border-t border-[var(--border-hairline)] my-0" />
        <p>{GATE_FOOTER}</p>
      </footer>
    </div>
  );
}

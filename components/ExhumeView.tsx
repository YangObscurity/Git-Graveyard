"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import type { DeathCertificate } from "@/lib/exhume/death-certificate";
import { postControl, startRun } from "@/lib/ui/api";
import { certificateFromRun } from "@/lib/ui/certificate";
import { rememberInviteCode } from "@/lib/ui/invite-session";
import { elapsedSeconds as runElapsedSeconds } from "@/lib/ui/run-model";
import { announceRunPhase } from "@/lib/ui/run-phase-bus";
import { describeOutcome, routes } from "@/lib/ui/run-routes";
import { useRunStream } from "@/lib/ui/use-run-stream";
import { CommandRow, type CommandRowItem } from "./CommandRow";
import { DeathCertificateView } from "./DeathCertificateView";
import { Mascot } from "./ui/Mascot";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface ExhumeViewProps {
  repoUrl: string;
  sha?: string;
  initialInviteCode?: string;
  initialRunId?: string;
  initialCertificate?: DeathCertificate | null;
  caps?: Record<string, unknown> | null;
  queueState?: string | null;
}

type ExhumeStage =
  | "idle"
  | "queued"
  | "running"
  | "certificate_ready"
  | "ended"
  | "cancelled";

function formatCapValue(value: unknown): string {
  if (value === null || value === undefined) return "not reported";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function formatClock(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * The recorded commands are already summarised by the Death Certificate's
 * steps table, so they collapse behind one "Run log (N steps)" row by default
 * and expand on demand. Exported so the disclosure can be unit tested.
 */
export function RunLogDisclosure({ rows }: { rows: readonly CommandRowItem[] }) {
  const [open, setOpen] = useState(false);
  const count = rows.length;
  return (
    <div data-testid="exhume-recorded-commands" className="crypt-well p-3">
      <button
        type="button"
        data-testid="exhume-run-log-toggle"
        aria-expanded={open}
        aria-controls="exhume-recorded-commands-body"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-[var(--fg-bone)] cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
      >
        <span>
          Run log ({count} {count === 1 ? "step" : "steps"})
        </span>
        <span aria-hidden="true" className="crypt-chevron inline-block">
          ▸
        </span>
      </button>
      <div
        id="exhume-recorded-commands-body"
        data-open={open ? "true" : "false"}
        aria-hidden={!open}
        inert={!open}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="space-y-2 pt-3">
            {rows.map((cmd) => (
              <CommandRow key={cmd.id} row={cmd} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ExhumeView({
  repoUrl,
  sha,
  initialInviteCode = "",
  initialRunId,
  initialCertificate,
  caps: propCaps,
  queueState: propQueueState,
}: ExhumeViewProps) {
  const [inviteCode, setInviteCode] = useState(initialInviteCode);
  const [showInviteCode, setShowInviteCode] = useState(false);
  const [runId, setRunId] = useState<string | null>(initialRunId ?? null);
  // Queue position from the start-run response, until the event log reports one.
  const [admittedPosition, setAdmittedPosition] = useState<number | null>(null);
  const [queueStatusText, setQueueStatusText] = useState<string | null>(
    propQueueState ?? null
  );
  const [exhumeError, setExhumeError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [now, setNow] = useState<number>(() => Date.now());
  // Bumped on "Run Exhume again" so the idle panel remounts and its crypt-enter
  // entrance replays instead of cutting abruptly from the ended/cancelled notice.
  const [restartKey, setRestartKey] = useState(0);

  // The run's own event log is the only source for queue position, command
  // rows and the certificate.
  const { view, reconnecting, loadError } = useRunStream(runId ?? "", {
    live: Boolean(runId) && !initialCertificate,
  });

  const certificate: DeathCertificate | null =
    initialCertificate ?? (runId ? certificateFromRun(view, runId) : null);

  const stage: ExhumeStage = certificate
    ? "certificate_ready"
    : !runId
    ? "idle"
    : view.phase === "done"
    ? view.outcome === "cancelled" || view.outcome === "killed"
      ? "cancelled"
      : "ended"
    : view.phase === "unknown" || view.phase === "queued"
    ? "queued"
    : "running";

  const queuePosition = view.queuePosition ?? admittedPosition;
  const commandRows = view.commands;
  const elapsedSeconds = runElapsedSeconds(view, now);
  const displaySha = sha ? sha.slice(0, 7) : "HEAD";

  // Live-run status shown before a run is started
  useEffect(() => {
    if (stage !== "idle" || propQueueState) {
      return;
    }
    let cancelled = false;

    async function fetchHealth() {
      try {
        const res = await fetch("/api/health");
        if (cancelled) return;
        if (!res.ok) {
          setQueueStatusText("Live run status is currently unavailable.");
          return;
        }
        const data = await res.json();
        if (cancelled) return;
        setQueueStatusText(
          typeof data.badgeText === "string" && data.badgeText
            ? data.badgeText
            : "Live run status was not reported."
        );
      } catch {
        if (!cancelled) {
          setQueueStatusText("Live run status is currently unavailable.");
        }
      }
    }

    fetchHealth();
    return () => {
      cancelled = true;
    };
  }, [stage, propQueueState]);

  // Elapsed clock while running
  useEffect(() => {
    if (stage !== "running") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stage]);

  // Let the nav stepper follow the run.
  useEffect(() => {
    if (runId && view.phase !== "unknown") {
      announceRunPhase({ runId, phase: view.phase, outcome: view.outcome });
    }
  }, [runId, view.phase, view.outcome]);

  async function handleStartExhume(e?: React.FormEvent) {
    if (e) {
      e.preventDefault();
    }
    const cleanCode = inviteCode.trim();
    if (!cleanCode) {
      setExhumeError("An invite code is required to start a live Exhume run.");
      return;
    }

    setIsSubmitting(true);
    setExhumeError(null);

    const result = await startRun({ url: repoUrl, sha, inviteCode: cleanCode });
    setIsSubmitting(false);
    if (!result.ok) {
      setExhumeError(result.message);
      return;
    }
    rememberInviteCode(result.runId, cleanCode);
    setAdmittedPosition(result.queuePosition);
    setRunId(result.runId);
  }

  // The run-control endpoint stops a queued or running run. The stage moves
  // when the resulting run.done event arrives on the stream.
  async function handleCancel() {
    if (!runId) return;
    setIsCancelling(true);
    setExhumeError(null);
    const result = await postControl(runId, "stop", "Failed to cancel the run");
    setIsCancelling(false);
    if (!result.ok) {
      setExhumeError(`${result.message} The run is still active; try again.`);
    }
  }

  function handleStartOver() {
    setRunId(null);
    setAdmittedPosition(null);
    setExhumeError(null);
    setRestartKey((key) => key + 1);
  }

  const endedOutcome = describeOutcome(view.outcome);

  const exhumeUiState =
    stage === "certificate_ready"
      ? "completed"
      : stage === "ended" || (stage === "idle" && Boolean(exhumeError))
      ? "error"
      : stage === "queued" || stage === "running"
      ? "exhuming"
      : inviteCode.trim()
      ? "ready"
      : "locked";

  const panelAccentClass =
    exhumeUiState === "completed"
      ? "border-[var(--state-risen-border)]"
      : exhumeUiState === "ready"
      ? "border-[var(--spectral-violet-border)]"
      : exhumeUiState === "exhuming"
      ? "border-[var(--arcane-amber-border)]"
      : exhumeUiState === "error"
      ? "border-[var(--crimson-seal-border)]"
      : "";

  const mascotState =
    stage === "running" || stage === "queued"
      ? "working"
      : stage === "certificate_ready"
      ? "done"
      : stage === "ended"
      ? "failed"
      : "idle";

  const stagePillProps: {
    tone: "emerald" | "amber" | "crimson" | "neutral";
    label: string;
    pulse?: boolean;
  } =
    stage === "certificate_ready"
      ? { tone: "emerald", label: "Certificate Ready" }
      : stage === "running"
      ? { tone: "amber", label: "Exhuming", pulse: true }
      : stage === "queued"
      ? { tone: "amber", label: "Queued", pulse: true }
      : stage === "cancelled"
      ? { tone: "neutral", label: "Cancelled" }
      : stage === "ended"
      ? { tone: endedOutcome.tone, label: endedOutcome.label }
      : exhumeError
      ? { tone: "crimson", label: "Error" }
      : inviteCode.trim()
      ? { tone: "emerald", label: "Ready" }
      : { tone: "amber", label: "Locked" };

  const capEntries =
    propCaps && typeof propCaps === "object" ? Object.entries(propCaps) : [];

  const activeRunNotice = (reconnecting || loadError || exhumeError) &&
    (stage === "queued" || stage === "running") && (
      <div
        data-testid="exhume-stream-notice"
        className="crypt-enter crypt-notice crypt-notice--wait text-xs text-[var(--state-wait-fg)]"
      >
        <StateGlyph family="wait" />
        <div className="space-y-1 min-w-0">
          {exhumeError && <p>{exhumeError}</p>}
          {loadError && <p>{loadError}</p>}
          {reconnecting && (
            <p>
              Reconnecting to the run. Showing events up to #{view.lastSeq}; the
              run keeps going on the server.
            </p>
          )}
        </div>
      </div>
    );

  return (
    <section
      id="exhume-section"
      data-testid="exhume-section"
      data-ui-element="exhume-view"
      data-ui-state={exhumeUiState}
      data-run-id={runId ?? undefined}
      className={`font-mono text-xs space-y-6 transition-colors scroll-mt-24 ${
        stage === "certificate_ready"
          ? ""
          : `crypt-panel p-6 ${panelAccentClass}`
      }`.trim()}
    >
      {/* Once the certificate exists it becomes the card, so the outer title
          and description are dropped to avoid a second, near-identical title. */}
      {stage !== "certificate_ready" && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--border-hairline)]">
          <div className="flex items-start gap-3.5 min-w-0">
            <Mascot role="exhumer" size={44} state={mascotState} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-base font-bold text-[var(--fg-bone)]">
                  Live Exhume &amp; Death Certificate
                </h2>
                <StatusPill
                  tone={stagePillProps.tone}
                  pulse={stagePillProps.pulse}
                  label={stagePillProps.label}
                />
              </div>
              <p className="text-[var(--fg-ash)] text-xs mt-1">
                Sandbox verification of real install, build, and test behavior.
              </p>
            </div>
          </div>

          {/* Elapsed clock while running */}
          {stage === "running" && (
            <div
              data-testid="exhume-elapsed-clock"
              className="crypt-well px-3 py-1.5 flex items-center gap-2 text-[var(--fg-parchment)] shrink-0"
            >
              <span className="text-[var(--fg-ash)] text-xs">Elapsed:</span>
              <span
                className={`text-sm font-bold tabular-nums ${
                  stage === "running"
                    ? "text-[var(--state-wait-fg)]"
                    : "text-[var(--fg-bone)]"
                }`}
              >
                {formatClock(elapsedSeconds)}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Stage 1: IDLE - Requirement 35.9 & 35.10 */}
      {stage === "idle" && (
        <div
          key={`exhume-idle-${restartKey}`}
          className="crypt-enter space-y-5"
          data-testid="exhume-idle-panel"
        >
          {/* What will run */}
          <div className="crypt-well p-4 space-y-2 text-[var(--fg-parchment)]">
            <h3 className="font-semibold text-[var(--fg-bone)] text-xs">
              What will run:
            </h3>
            <p className="text-[var(--fg-ash)] leading-relaxed text-xs">
              A fresh sandbox clones the repository at commit{" "}
              <code className="text-[var(--fg-bone)] font-bold bg-[var(--bg-slab)] px-1.5 py-0.5 rounded-[var(--radius-tag)] border border-[var(--border-hairline)]">
                {displaySha}
              </code>
              , then runs the repository&apos;s own install, build and test commands
              on a current Node/Python. The repository&apos;s code will run
              inside the sandbox. The sandbox has limited network access.
            </p>
          </div>

          {/* Caps and queue state */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs text-[var(--fg-ash)]">
            <div
              data-testid="exhume-caps-info"
              className="crypt-well p-3.5 space-y-1"
            >
              <span className="text-[var(--fg-ash)] text-xs block font-semibold">
                Execution Caps
              </span>
              {capEntries.length > 0 ? (
                <ul className="text-[var(--fg-parchment)] space-y-0.5">
                  {capEntries.map(([key, value]) => (
                    <li key={key}>
                      {key}: {formatCapValue(value)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[var(--fg-parchment)]">
                  Set by your invite code. The Pact lists the ceilings before
                  you approve it.
                </p>
              )}
            </div>
            <div
              data-testid="exhume-queue-info"
              className="crypt-well p-3.5 space-y-1"
            >
              <span className="text-[var(--fg-ash)] text-xs block font-semibold">
                Admission Queue State
              </span>
              <p className="text-[var(--fg-parchment)]">
                {queueStatusText || "Checking queue capacity..."}
              </p>
            </div>
          </div>

          {/* Invite Code Input and Exhume CTA */}
          <form onSubmit={handleStartExhume} className="space-y-4 pt-2">
            <div className="crypt-field">
              <label
                htmlFor="tomb-invite-code"
                className="block text-xs font-semibold text-[var(--fg-parchment)]"
              >
                Invite Code
              </label>
              <div className="w-full sm:w-96 flex items-stretch gap-2">
                <input
                  id="tomb-invite-code"
                  data-testid="tomb-invite-code-input"
                  type={showInviteCode ? "text" : "password"}
                  autoComplete="off"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value)}
                  placeholder="Enter invite code to unlock live Exhume"
                  className="crypt-input flex-1 min-w-0"
                />
                <button
                  type="button"
                  data-testid="tomb-invite-code-toggle"
                  aria-pressed={showInviteCode}
                  aria-controls="tomb-invite-code"
                  aria-label={showInviteCode ? "Hide invite code" : "Show invite code"}
                  onClick={() => setShowInviteCode((prev) => !prev)}
                  className="crypt-btn-ghost px-3 rounded text-xs font-semibold shrink-0"
                >
                  {showInviteCode ? "Hide" : "Show"}
                </button>
              </div>
            </div>

            {/* Error notice */}
            {exhumeError && (
              <div
                role="alert"
                data-testid="exhume-error-notice"
                className="crypt-enter crypt-notice crypt-notice--fail text-[var(--state-fail-fg)] text-xs"
              >
                <StateGlyph family="fail" />
                <span>{exhumeError}</span>
              </div>
            )}

            {/* CTA Buttons and Replay link */}
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="submit"
                disabled={!inviteCode.trim() || isSubmitting}
                data-testid="start-exhume-button"
                className="crypt-btn-primary text-xs"
              >
                <StateGlyph family="risen" variant="play" className="text-white" />
                <span>{isSubmitting ? "Starting Exhume..." : "Exhume"}</span>
              </button>

              {/* Requirement 35.10: Without code, offer link to a Replay */}
              {!inviteCode.trim() && (
                <div
                  data-testid="no-code-replay-offer"
                  className="text-xs text-[var(--fg-ash)] space-y-1"
                >
                  <p
                    data-testid="no-code-exhume-reason"
                    className="text-[var(--state-wait-fg)]"
                  >
                    The Exhume button is disabled because a live run needs an
                    invite code. The autopsy above and recorded runs are still
                    available.
                  </p>
                  <p>
                    No invite code?{" "}
                    <Link
                      href="/replay"
                      transitionTypes={["ritual-forward"]}
                      data-testid="no-code-replay-link"
                      className="underline text-[var(--fg-bone)] hover:text-[var(--state-risen-fg)] transition-colors"
                    >
                      Watch the Replay of a recorded run
                    </Link>
                    .
                  </p>
                </div>
              )}
            </div>
          </form>
        </div>
      )}

      {/* Stage 2: QUEUED - Requirement 35.11 Waiting Room Strip */}
      {stage === "queued" && (
        <div
          data-testid="waiting-room-strip"
          className="crypt-enter crypt-notice crypt-notice--wait text-[var(--fg-parchment)] text-xs justify-between items-center"
        >
          <div className="flex items-start gap-3 min-w-0">
            <StateGlyph family="wait" variant="queue" className="mt-0.5" />
            <div>
              <span className="font-bold text-sm text-[var(--fg-bone)] block">
                Waiting Room
              </span>
              <p className="mt-0.5 text-[var(--state-wait-fg)]">
                {typeof queuePosition === "number" ? (
                  <>
                    You are at position{" "}
                    <span
                      data-testid="exhume-queue-position"
                      className="font-bold text-[var(--fg-bone)]"
                    >
                      {queuePosition}
                    </span>{" "}
                    in the admission queue. Your place is kept.
                  </>
                ) : (
                  "Your run is in the admission queue. Your place is kept."
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={isCancelling}
            data-testid="cancel-queued-exhume"
            className="crypt-btn-ghost crypt-btn-sm text-xs shrink-0"
          >
            {isCancelling ? "Cancelling..." : "Cancel"}
          </button>
        </div>
      )}

      {/* Stage 3: RUNNING - Requirement 35.12 Row per command as it starts */}
      {stage === "running" && (
        <div className="crypt-enter space-y-4" data-testid="exhume-running-panel">
          <div className="flex items-center justify-between gap-3 pb-3 border-b border-[var(--border-hairline)]">
            <div className="flex items-center gap-2.5">
              <StateGlyph family="wait" variant="flame" />
              <span className="text-xs text-[var(--fg-bone)] font-semibold">
                Executing sandbox baseline commands...
              </span>
            </div>
            <button
              type="button"
              onClick={handleCancel}
              disabled={isCancelling}
              data-testid="cancel-running-exhume"
              className="crypt-btn-danger crypt-btn-sm text-xs"
            >
              {isCancelling ? "Cancelling..." : "Cancel"}
            </button>
          </div>

          {/* List of Command Rows inside recessed probe log pane. The pane
              reserves the height of four rows from the first frame so the
              placeholder never swaps into a taller list and shifts the page. */}
          <div
            className="crypt-well p-3 space-y-2 max-h-96 overflow-y-auto min-h-[15rem]"
            aria-busy={commandRows.length === 0}
          >
            {commandRows.length === 0 ? (
              <div data-testid="exhume-skeleton-rows" className="space-y-2">
                <div aria-hidden="true" className="space-y-2">
                  {[0, 1, 2, 3].map((i) => (
                    <div
                      key={i}
                      className="h-12 rounded-[var(--radius-well)] border border-dashed border-[var(--border-hairline)] bg-[var(--bg-crypt)]"
                    />
                  ))}
                </div>
                <p
                  role="status"
                  className="text-xs text-[var(--fg-ash)] p-1 text-center"
                >
                  Waiting for sandbox to initialize...
                </p>
              </div>
            ) : (
              commandRows.map((cmd) => <CommandRow key={cmd.id} row={cmd} />)
            )}
          </div>
        </div>
      )}

      {activeRunNotice}

      {/* Stage 4: CERTIFICATE READY - Requirement 35.13 */}
      {stage === "certificate_ready" && certificate && (
        <div className="crypt-enter space-y-6">
          {/* The live commands are already recorded in the certificate's steps
              table, so they stay available behind one disclosure row. */}
          {commandRows.length > 0 && <RunLogDisclosure rows={commandRows} />}

          {/* Cue that the certificate is below the fold, and that it clears the
              sticky header when followed. */}
          <div className="sticky top-24 z-20 self-start">
            <a
              href="#death-certificate-view"
              data-testid="certificate-ready-pill"
              className="crypt-btn-primary crypt-btn-sm text-xs rounded-xl shadow-lg inline-flex items-center gap-2"
            >
              <StateGlyph family="risen" variant="check" className="text-white" />
              <span>Certificate ready ↓</span>
            </a>
          </div>

          <DeathCertificateView
            certificate={certificate}
            runId={runId || undefined}
          />
        </div>
      )}

      {/* Stage 5: ENDED without a certificate (error, budget stop, ...) */}
      {stage === "ended" && runId && (
        <div
          data-testid="exhume-ended-notice"
          className="crypt-enter crypt-notice crypt-notice--fail text-xs flex-col space-y-3"
        >
          <div className="flex items-start gap-2.5">
            <StateGlyph family="fail" />
            <div className="space-y-1.5">
              <p className="font-semibold text-[var(--fg-bone)]">
                The run ended before a Death Certificate was recorded. Outcome:{" "}
                {endedOutcome.label}.
              </p>
              {(view.error || view.outcomeReason) && (
                <p className="text-[var(--fg-parchment)]">
                  {view.error ?? view.outcomeReason}
                </p>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* The kept event log is a JSON API endpoint, not an App Router page:
                a plain anchor avoids hijacking it through the client router. */}
            <a
              href={routes.eventLog(runId)}
              className="underline text-[var(--fg-bone)] hover:text-[var(--state-risen-fg)] transition-colors"
            >
              View the kept event log
            </a>
            <button
              type="button"
              onClick={handleStartOver}
              className="crypt-btn-ghost crypt-btn-sm text-xs"
            >
              Run Exhume again
            </button>
          </div>
        </div>
      )}

      {/* Stage 6: CANCELLED */}
      {stage === "cancelled" && (
        <div
          data-testid="exhume-cancelled-notice"
          className="crypt-enter crypt-well p-4 text-[var(--fg-ash)] text-xs space-y-3"
        >
          <p className="font-semibold text-[var(--fg-bone)] flex items-center gap-2">
            <StateGlyph family="idle" variant="coffin" />
            <span>
              {view.outcome === "killed"
                ? "The run was stopped by the owner."
                : "Exhume was stopped by the user."}
            </span>
          </p>
          <button
            type="button"
            onClick={handleStartOver}
            className="crypt-btn-ghost crypt-btn-sm text-xs"
          >
            Run Exhume again
          </button>
        </div>
      )}
    </section>
  );
}

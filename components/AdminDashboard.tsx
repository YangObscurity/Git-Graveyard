"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Mascot } from "@/components/ui/Mascot";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill } from "@/components/ui/StatusPill";
import { KillSwitchModal, type KillSwitchModalLevel } from "@/components/KillSwitchModal";
import {
  announceAssertive,
  announcePolite,
} from "@/components/a11y/AriaAnnouncer";
import { routes } from "@/lib/ui/run-routes";
import {
  executeKillSwitch,
  getAdminSession,
  getKillSwitch,
  getPromotionAudit,
  isPromotionAuditPassed,
  getQueue,
  listAdminRuns,
  listInviteCodes,
  runAdminAction,
  signInAdmin,
  type AdminApiResult,
  type AdminKillSwitchData,
  type AdminKillSwitchPreview,
  type AdminRunData,
} from "@/lib/ui/admin-api";

export interface AdminInviteCodeView {
  codeHash: string;
  allowedRunCount?: number;
  usedRunCount?: number;
  expiresAt?: number | null;
  label?: string | null;
}

export interface AdminRunView {
  runId: string;
  repository?: string | null;
  outcome?: string | null;
  phase?: string | null;
  isPublished?: boolean;
  isRemoved?: boolean;
  reviewed?: boolean;
}

export interface AdminPromotionAuditView {
  present: boolean;
  verified: boolean;
  actor?: string | null;
  signedAt?: number | null;
}

export interface AdminProbeP15View {
  getUsageAdvertised: boolean;
}

export interface AdminDashboardProps {
  /** Explicit session state (tests and SSR). When omitted the client fetches it. */
  authenticated?: boolean;
  actor?: { id: string; role: string } | null;
  inviteCodes?: AdminInviteCodeView[] | null;
  runs?: AdminRunView[] | null;
  promotionAudit?: AdminPromotionAuditView | null;
  probeP15?: AdminProbeP15View | null;
  activeRunCount?: number;
  queuedRunCount?: number;
  /** Optional sign-in error surfaced by the client flow (tests and SSR). */
  signInError?: string | null;
}

const PRODUCTION_LOCK_MESSAGE =
  "Production mode is locked. A signed pre-promotion audit record is required before the Necromancer can switch to production mode.";

const PRODUCTION_MODE_DEPLOYMENT_MESSAGE =
  "Switching to production mode is done in the deployment configuration.";

const P15_CREDIT_NOTE =
  "The Kiro CLI does not advertise _kiro/account/getUsage, so the credit balance cannot be read here. Check the credit balance in the Kiro portal.";

// The logical redaction fields the Admin redact route accepts. Kept in sync with
// the route's allowed list so the dashboard form can validate before sending.
const ALLOWED_REDACTION_FIELDS: readonly string[] = [
  "logs",
  "stdout",
  "stderr",
  "diff",
  "messages",
  "prompts",
  "commands",
  "report",
];

const KILL_SWITCH_UNAVAILABLE_MESSAGE = "Affected run count unavailable";

function mapRunData(raw: AdminRunData): AdminRunView {
  const metadata =
    raw.metadata && typeof raw.metadata === "object"
      ? (raw.metadata as Record<string, unknown>)
      : {};
  return {
    runId: raw.runId,
    repository: raw.repository ?? null,
    outcome: raw.outcome ?? null,
    phase: raw.phase ?? null,
    isPublished: raw.isPublished === true,
    isRemoved: raw.isRemoved === true,
    reviewed: raw.reviewed === true || metadata.reviewed === true,
  };
}

export function AdminDashboard({
  authenticated,
  actor,
  inviteCodes,
  runs,
  promotionAudit,
  probeP15,
  activeRunCount,
  queuedRunCount,
  signInError,
}: AdminDashboardProps) {
  const [session, setSession] = useState<{ authenticated: boolean; actor: { id: string; role: string } | null }>(
    { authenticated: authenticated ?? false, actor: actor ?? null }
  );
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({});
  const [killSwitchOpen, setKillSwitchOpen] = useState<boolean>(false);
  const [token, setToken] = useState<string>("");
  const [showToken, setShowToken] = useState<boolean>(false);
  const [signInErrorState, setSignInErrorState] = useState<string | null>(null);
  const [signInPending, setSignInPending] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [fetchedCodes, setFetchedCodes] = useState<AdminInviteCodeView[] | null>(null);
  const [fetchedRuns, setFetchedRuns] = useState<AdminRunView[] | null>(null);
  const [fetchedAudit, setFetchedAudit] = useState<AdminPromotionAuditView | null>(null);
  const [fetchedQueueDepth, setFetchedQueueDepth] = useState<number | null>(null);
  const [sectionErrors, setSectionErrors] = useState<Record<string, string>>({});
  const [runActionError, setRunActionError] = useState<string | null>(null);
  const [killSwitchError, setKillSwitchError] = useState<string | null>(null);
  const [killSwitchResult, setKillSwitchResult] = useState<string | null>(null);
  const [killAlarmRinging, setKillAlarmRinging] = useState<boolean>(false);
  const [fetchedKillPreviews, setFetchedKillPreviews] = useState<AdminKillSwitchPreview[] | null>(
    null
  );
  const [killPreviewsUnavailable, setKillPreviewsUnavailable] = useState<boolean>(false);
  const [redactTarget, setRedactTarget] = useState<string | null>(null);
  const [lastRedactRunId, setLastRedactRunId] = useState<string | null>(null);
  const [redactFieldsInput, setRedactFieldsInput] = useState<string>("");
  const [redactError, setRedactError] = useState<string | null>(null);
  const redactButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  // A per-open session for the redact form: a monotonic counter plus the run it
  // belongs to. An async submission captures the session it started in, so a
  // result that settles after the form was closed or reopened (even for the same
  // run) can tell it is stale and avoid closing the newer form.
  const redactSessionCounterRef = useRef(0);
  const redactSessionRef = useRef<{ sessionId: number; runId: string } | null>(null);
  // Tracks the active kill-switch modal opening so a stale 409/error from a
  // closed session cannot overwrite a reopened dialog's error or refresh previews.
  const killSwitchSessionCounterRef = useRef(0);
  const killSwitchSessionRef = useRef<number | null>(null);

  // Only the client fetches the session; an explicit prop (tests, SSR) wins.
  useEffect(() => {
    if (authenticated !== undefined) return;
    let cancelled = false;
    getAdminSession()
      .then((result) => {
        if (cancelled || !result.ok) return;
        setSession({
          authenticated: result.data.authenticated === true,
          actor: result.data.actor ?? null,
        });
      })
      .catch(() => {
        // A failed lookup leaves the dashboard in the sign-in state.
      });
    return () => {
      cancelled = true;
    };
  }, [authenticated]);

  // After sign-in (and only then) load the admin data through the typed
  // wrappers. Explicit props win, so a caller that supplies them (tests, SSR)
  // never triggers a fetch.
  useEffect(() => {
    if (!session.authenticated) return;
    if (authenticated !== undefined) return;
    let cancelled = false;
    setLoading(true);
    setSectionErrors({});
    (async () => {
      const [codes, runList, audit, queue, killSwitch] = await Promise.all([
        listInviteCodes(),
        listAdminRuns(),
        getPromotionAudit(),
        getQueue(),
        getKillSwitch(),
      ]);
      if (cancelled) return;
      const errors: Record<string, string> = {};
      if (codes.ok) {
        setFetchedCodes(codes.data.inviteCodes ?? []);
      } else {
        errors.inviteCodes = codes.message;
      }
      if (runList.ok) {
        setFetchedRuns(runList.data.map(mapRunData));
      } else {
        errors.runs = runList.message;
      }
      if (audit.ok) {
        // Fail closed: an unreadable or unverified audit is treated as missing. A
        // valid signature alone is not enough; the promotion gate must report a
        // passing pre-promotion (G1) audit document.
        setFetchedAudit({
          present: audit.data.present === true,
          verified: isPromotionAuditPassed(audit.data),
          actor: audit.data.actor ?? null,
          signedAt: audit.data.signedAt ?? null,
        });
      } else {
        errors.promotionAudit = audit.message;
        setFetchedAudit(null);
      }
      if (queue.ok) {
        setFetchedQueueDepth(queue.data.queue?.depth ?? 0);
      } else {
        errors.queue = queue.message;
      }
      applyKillPreviews(killSwitch);
      setSectionErrors(errors);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [session.authenticated, authenticated]);

  async function handleSignIn(): Promise<void> {
    const value = token.trim();
    if (value.length === 0) {
      const message = "Enter the admin token to sign in.";
      setSignInErrorState(message);
      return;
    }
    setSignInPending(true);
    setSignInErrorState(null);
    const result = await signInAdmin(value);
    if (!result.ok) {
      // The `<p role="alert">` error banner announces this failure once; a
      // matching announcePolite here would double-speak the same error.
      setSignInErrorState(result.message);
      setSignInPending(false);
      return;
    }
    // Re-read the session so the dashboard reflects the server-trusted actor.
    const reloaded = await getAdminSession();
    const nextSession = reloaded.ok
      ? {
          authenticated: reloaded.data.authenticated === true,
          actor: reloaded.data.actor ?? null,
        }
      : {
          authenticated: result.data.authenticated === true,
          actor: result.data.actor ?? null,
        };
    setSession(nextSession);
    setToken("");
    setShowToken(false);
    setSignInPending(false);
    if (nextSession.authenticated) {
      announcePolite("Signed in to Admin dashboard.");
    } else {
      announcePolite("Admin sign-in did not establish an authenticated session.");
    }
  }

  async function handleReviewChange(runId: string, checked: boolean): Promise<void> {
    setReviewed((prev) => ({ ...prev, [runId]: checked }));
    if (!checked) {
      announcePolite(`Review confirmation cleared for ${runId}.`);
      return;
    }
    setRunActionError(null);
    const result = await runAdminAction(runId, { action: "review" });
    if (!result.ok) {
      // The server refused the review, so the local gate must not stay open.
      setReviewed((prev) => ({ ...prev, [runId]: false }));
      setRunActionError(result.message);
      announcePolite(`Review confirmation failed for ${runId}: ${result.message}`);
      return;
    }
    announcePolite(`Review confirmed for ${runId}.`);
  }

  async function handleRunAction(
    runId: string,
    action: "publish" | "redact" | "hide"
  ): Promise<void> {
    setRunActionError(null);
    const result = await runAdminAction(runId, { action });
    if (!result.ok) {
      setRunActionError(result.message);
      announcePolite(`Failed to ${action} run ${runId}: ${result.message}`);
      return;
    }
    announcePolite(
      action === "publish"
        ? `Published run ${runId} to History.`
        : action === "hide"
        ? `Hidden run ${runId} (Removed by the owner).`
        : `Redacted run ${runId}.`
    );
    const reloaded = await listAdminRuns();
    if (reloaded.ok) {
      setFetchedRuns(reloaded.data.map(mapRunData));
    }
  }

  async function handleKillSwitchConfirm(
    level: KillSwitchModalLevel,
    phrase: string
  ): Promise<boolean> {
    const sessionId = killSwitchSessionRef.current;
    setKillSwitchError(null);
    setKillSwitchResult(null);
    const result = await executeKillSwitch(level, phrase);
    const stillSameSession =
      sessionId !== null && killSwitchSessionRef.current === sessionId;
    if (!result.ok) {
      if (!stillSameSession) {
        return false;
      }
      // A 409 means the affected runs changed after the Admin read the count, so the typed
      // phrase is now stale. Surface the new count and reload the previews; the modal keeps
      // Execute disabled until the operator types the new phrase.
      if (result.status === 409) {
        const message =
          "The number of affected runs changed. Review the new count and type the new phrase.";
        setKillSwitchError(message);
        announcePolite(message);
        void refreshKillSwitchPreviews(sessionId);
      } else {
        // Keep the modal open with the error so the operator can retry.
        setKillSwitchError(result.message);
        announcePolite(`Kill switch failed: ${result.message}`);
      }
      return false;
    }
    const successMessage = `Kill switch executed: ${level}.`;
    setKillSwitchResult(successMessage);
    setKillAlarmRinging(true);
    announceAssertive(successMessage);
    // Signal success without snapping the modal shut: KillSwitchModal plays its
    // `.is-closing` exit animation and then calls onClose, which sets `killSwitchOpen`
    // to false cleanly after the 240ms transition (or immediately under reduced motion).
    return true;
  }

  /** Records the kill-switch previews, or marks them unavailable so the UI never shows 0. */
  function applyKillPreviews(result: AdminApiResult<AdminKillSwitchData>): void {
    if (result.ok && Array.isArray(result.data.previews)) {
      setFetchedKillPreviews(result.data.previews);
      setKillPreviewsUnavailable(false);
    } else {
      setFetchedKillPreviews(null);
      setKillPreviewsUnavailable(true);
    }
  }

  /** Re-reads the kill-switch previews; used when the modal opens or hits 409. */
  async function refreshKillSwitchPreviews(
    expectedSessionId: number | null = killSwitchSessionRef.current
  ): Promise<void> {
    const result = await getKillSwitch();
    if (expectedSessionId === null || killSwitchSessionRef.current !== expectedSessionId) {
      return;
    }
    applyKillPreviews(result);
  }

  function openKillSwitch(): void {
    // Drop the previously loaded previews so the modal cannot arm Execute against a stale
    // count; it stays disabled until the refresh below succeeds and the phrase is rebuilt from
    // the fresh count. Reset ringing state so a subsequent confirmation replays M10 cleanly.
    const nextSessionId = killSwitchSessionCounterRef.current + 1;
    killSwitchSessionCounterRef.current = nextSessionId;
    killSwitchSessionRef.current = nextSessionId;
    setKillSwitchError(null);
    setKillAlarmRinging(false);
    setFetchedKillPreviews(null);
    setKillPreviewsUnavailable(false);
    setKillSwitchOpen(true);
    void refreshKillSwitchPreviews(nextSessionId);
  }

  /** Opens the redact form for a run, resetting any prior input and error. */
  function openRedactForm(runId: string): void {
    redactSessionCounterRef.current += 1;
    redactSessionRef.current = { sessionId: redactSessionCounterRef.current, runId };
    setRedactTarget(runId);
    setLastRedactRunId(runId);
    setRedactFieldsInput("");
    setRedactError(null);
  }

  /** Collapses the redact form without clearing inputs mid-animation; restores focus when requested. */
  function closeRedactForm(restoreFocus = false): void {
    const closingRunId = redactTarget;
    redactSessionRef.current = null;
    setRedactTarget(null);
    if (restoreFocus && closingRunId) {
      const trigger = redactButtonRefs.current[closingRunId];
      if (trigger && typeof trigger.focus === "function") {
        trigger.focus();
      }
    }
  }

  /**
   * Validates the requested field names against the route's allowed redaction
   * fields, then sends the redact action. An empty or invalid list is rejected
   * client-side and never sent (the route also rejects an empty target list).
   */
  async function submitRedact(runId: string): Promise<void> {
    // Snapshot the session that issued this request before awaiting, so a result
    // that settles after the form was closed or reopened can be detected as stale.
    const sessionId = redactSessionRef.current?.sessionId ?? null;
    const requested = redactFieldsInput
      .split(/[\s,]+/)
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    if (requested.length === 0) {
      // The `<p role="alert">` redact error banner announces this once, so no
      // duplicate announcePolite is issued here.
      const message = "Enter at least one redaction field.";
      setRedactError(message);
      return;
    }
    const invalid = requested.filter((name) => !ALLOWED_REDACTION_FIELDS.includes(name));
    if (invalid.length > 0) {
      const message = `Unsupported redaction field${invalid.length === 1 ? "" : "s"}: ${invalid.join(", ")}.`;
      setRedactError(message);
      return;
    }
    setRedactError(null);
    setRunActionError(null);
    const result = await runAdminAction(runId, { action: "redact", fields: requested });
    const stillSameSession =
      sessionId !== null &&
      redactSessionRef.current?.sessionId === sessionId &&
      redactSessionRef.current?.runId === runId;
    if (!result.ok) {
      if (stillSameSession) {
        // The open form's `<p role="alert">` banner announces this exactly once;
        // the section banner shares the text but carries no role.
        setRedactError(result.message);
        setRunActionError(result.message);
      } else {
        // The form that issued this request is collapsed or belongs to another
        // run, so nothing there can announce. Never write `redactError` (it must
        // not leak into another run's or a reopened form); surface a run-scoped
        // message in the role-less section banner and announce it politely.
        const scoped = `Run ${runId}: ${result.message}`;
        setRunActionError(scoped);
        announcePolite(scoped);
      }
      return;
    }
    // Only collapse the form and restore focus when this run's form is still the
    // one open; if the operator closed or switched forms mid-request, the newer
    // form must stay open and keep focus instead of being collapsed back.
    if (stillSameSession) {
      closeRedactForm(true);
    }
    setReviewed((current) => ({ ...current, [runId]: true }));
    announcePolite(`Redacted ${requested.join(", ")} for run ${runId}.`);
    const reloaded = await listAdminRuns();
    if (reloaded.ok) {
      setFetchedRuns(reloaded.data.map(mapRunData));
    }
  }

  const shownSignInError = signInErrorState ?? signInError ?? null;

  // Unauthenticated: the sign-in state is the ONLY thing rendered. No invite
  // codes, runs, settings or kill controls are exposed.
  if (!session.authenticated) {
    return (
      <div
        data-testid="admin-signin"
        data-ui-element="admin-dashboard"
        data-ui-state="unauthenticated"
        className="crypt-enter crypt-panel-engraved rounded-2xl p-6 md:p-8 font-mono space-y-5 max-w-xl mx-auto"
      >
        <div className="flex items-center gap-3.5">
          <div className="p-1.5 rounded-2xl border border-[var(--spectral-violet-border)] bg-[var(--kiro-purple-soft)]">
            <Mascot role="necromancer" size={36} />
          </div>
          <div>
            <div className="text-xs uppercase tracking-[0.2em] text-[var(--fg-ash)] font-semibold">
              ADMIN
            </div>
            <h1 className="font-serif-ritual text-2xl md:text-3xl font-bold text-bone">Admin sign-in</h1>
          </div>
        </div>
        <p className="text-sm text-ash">
          Sign in to manage this Git-Graveyard deployment.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSignIn();
          }}
          className="space-y-4"
        >
          <div className="crypt-field">
            <label htmlFor="admin-token" className="text-xs text-ash block font-semibold">
              Admin token
            </label>
            <div className="flex items-stretch gap-2">
              <input
                id="admin-token"
                data-testid="admin-token-input"
                type={showToken ? "text" : "password"}
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                aria-invalid={Boolean(shownSignInError) || undefined}
                aria-describedby={shownSignInError ? "admin-signin-error" : undefined}
                className="crypt-input flex-1 min-w-0 rounded-xl text-sm"
                placeholder="Enter the admin token"
              />
              <button
                type="button"
                data-testid="admin-token-toggle"
                aria-controls="admin-token"
                aria-label={showToken ? "Hide admin token" : "Show admin token"}
                onClick={() => setShowToken((prev) => !prev)}
                className="crypt-btn-ghost px-3 rounded-xl text-xs font-semibold shrink-0"
              >
                {showToken ? "Hide" : "Show"}
              </button>
            </div>
          </div>
          <button
            type="submit"
            data-testid="admin-signin-button"
            disabled={signInPending}
            aria-busy={signInPending}
            className="crypt-btn-primary px-5 py-2.5 rounded-xl text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {signInPending ? "Signing in..." : "Sign in"}
          </button>
          {shownSignInError ? (
            <p
              id="admin-signin-error"
              role="alert"
              data-testid="admin-signin-error"
              className="crypt-enter text-xs text-[var(--state-fail-fg)]"
            >
              {shownSignInError}
            </p>
          ) : null}
        </form>
        <p className="text-xs text-dust">
          The token is verified on the server and is never stored in the page.
        </p>
      </div>
    );
  }

  const codes = inviteCodes ?? fetchedCodes ?? [];
  const runList = runs ?? fetchedRuns ?? [];
  const audit = promotionAudit !== undefined ? promotionAudit : fetchedAudit;
  const auditVerified = Boolean(audit?.present && audit?.verified);

  // The server list is authoritative: it already excludes unfinished runs and
  // includes killed/failed runs in other phases, so the client must not re-filter.
  const finishedRuns = runList;

  // Derive the affected run counts from the kill-switch previews so the modal and
  // the summary reflect the server's blast radius. When the previews cannot be
  // read the counts stay undefined (never defaulted to 0) and the UI shows an
  // explicit unavailable message with Execute kept disabled.
  const previewByLevel = new Map<string, AdminKillSwitchPreview>();
  if (fetchedKillPreviews) {
    for (const preview of fetchedKillPreviews) {
      previewByLevel.set(preview.level, preview);
    }
  }
  const activeFromPreview = previewByLevel.get("stop_gracefully")?.affectedRunCount;
  const queuedFromPreview = previewByLevel.get("pause_new_runs")?.affectedRunCount;
  const active = activeFromPreview ?? activeRunCount;
  const queued = queuedFromPreview ?? queuedRunCount ?? fetchedQueueDepth;
  const killCountsKnown = active !== undefined && queued !== undefined;

  return (
    <div
      data-testid="admin-dashboard"
      data-ui-element="admin-dashboard"
      data-ui-state="authenticated"
      className="crypt-enter space-y-6 font-mono"
    >
      <header className="crypt-panel-engraved rounded-2xl p-6 md:p-7 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="mt-0.5 p-1.5 rounded-2xl border border-[var(--spectral-violet-border)] bg-[var(--kiro-purple-soft)]">
            <Mascot role="necromancer" size={36} />
          </div>
          <div>
            <div className="text-xs uppercase tracking-[0.2em] text-[var(--fg-ash)] font-semibold">
              ADMIN
            </div>
            <h1 className="font-serif-ritual text-2xl md:text-3xl font-bold text-bone">Admin dashboard</h1>
            <p className="text-xs text-ash mt-1">
              Signed in as {session.actor?.id ?? "owner"}
              {session.actor?.role ? ` (${session.actor.role})` : ""}.
            </p>
          </div>
        </div>
        <StatusPill tone="emerald" label="Signed in" testId="admin-signed-in-pill" />
      </header>

      {/* Requirement 44.14: production mode stays locked without a signed pre-promotion audit */}
      <section
        data-testid="admin-production-mode"
        className="crypt-panel rounded-2xl p-5 space-y-3 border-l-2 border-l-[var(--arcane-amber)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-bone">Necromancer production mode</h2>
          <StatusPill
            tone={auditVerified ? "emerald" : "neutral"}
            label={auditVerified ? "Audit verified" : "Locked"}
            icon={
              <StateGlyph
                family={auditVerified ? "risen" : "idle"}
                variant={auditVerified ? "seal" : "lock"}
              />
            }
          />
        </div>
        {auditVerified ? (
          <p data-testid="admin-production-unlocked" className="text-xs text-[var(--state-risen-fg)]">
            A signed pre-promotion audit record exists. The Necromancer can be switched
            to production mode.
          </p>
        ) : (
          <p data-testid="admin-production-lock" className="text-xs text-[var(--state-wait-fg)]">
            {PRODUCTION_LOCK_MESSAGE}
          </p>
        )}
        <p data-testid="admin-production-deployment-note" className="text-xs text-ash">
          {PRODUCTION_MODE_DEPLOYMENT_MESSAGE}
        </p>
        <button
          type="button"
          data-testid="admin-production-toggle"
          disabled
          className="crypt-btn-ghost crypt-btn-sm rounded-xl disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Switch Necromancer to production mode
        </button>
      </section>

      {/* Probe P15: credit balance source */}
      {probeP15 && !probeP15.getUsageAdvertised ? (
        <section
          data-testid="admin-p15-credit-note"
          className="crypt-notice crypt-notice--wait rounded-2xl p-4 text-xs text-[var(--state-wait-fg)]"
        >
          <StateGlyph family="wait" variant="hourglass" />
          <span>{P15_CREDIT_NOTE}</span>
        </section>
      ) : null}

      {/* Invite codes */}
      <section data-testid="admin-invite-codes" className="crypt-panel rounded-2xl p-5 space-y-3">
        <h2 className="text-base font-semibold text-bone">Invite codes</h2>
        {loading && inviteCodes === undefined ? (
          <p data-testid="admin-invite-loading" className="text-xs text-ash">
            Loading invite codes...
          </p>
        ) : sectionErrors.inviteCodes ? (
          <p data-testid="admin-invite-error" className="text-xs text-[var(--state-fail-fg)]">
            {sectionErrors.inviteCodes}
          </p>
        ) : codes.length === 0 ? (
          <p data-testid="admin-invite-empty" className="text-xs text-ash">
            No invite codes have been created yet.
          </p>
        ) : (
          <ul className="space-y-2 text-xs text-parchment">
            {codes.map((code) => (
              <li
                key={code.codeHash}
                data-testid="admin-invite-code-item"
                className="crypt-well rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <span className="text-dust">
                  {code.label ?? "invite code"} | {code.codeHash.slice(0, 8)}
                </span>
                <span>
                  {code.usedRunCount ?? 0} / {code.allowedRunCount ?? 0} runs used
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {/* Finished runs: publish, redact and hide */}
      <section data-testid="admin-runs" className="crypt-panel rounded-2xl p-5 space-y-4">
        <h2 className="text-base font-semibold text-bone">Finished runs</h2>
        {loading && runs === undefined ? (
          <p data-testid="admin-runs-loading" className="text-xs text-ash">
            Loading runs...
          </p>
        ) : sectionErrors.runs ? (
          <p data-testid="admin-runs-error" className="text-xs text-[var(--state-fail-fg)]">
            {sectionErrors.runs}
          </p>
        ) : finishedRuns.length === 0 ? (
          <p data-testid="admin-runs-empty" className="text-xs text-ash">
            No finished runs are waiting for review.
          </p>
        ) : (
          <ul className="space-y-3">
            {finishedRuns.map((run) => {
              const isReviewed = reviewed[run.runId] ?? run.reviewed === true;
              const isRedactOpen = redactTarget === run.runId;
              const redactPanelId = `admin-redact-panel-${run.runId}`;
              const showRedactError = Boolean(redactError) && lastRedactRunId === run.runId;
              const redactErrorId = `admin-redact-error-${run.runId}`;
              return (
                <li
                  key={run.runId}
                  data-testid={`admin-run-${run.runId}`}
                  className="crypt-well rounded-xl p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-bone">
                      {run.repository ?? run.runId}
                    </span>
                    <StatusPill
                      tone={run.isRemoved ? "crimson" : run.isPublished ? "emerald" : "neutral"}
                      label={
                        run.isRemoved
                          ? "Removed by the owner"
                          : run.isPublished
                          ? "Published"
                          : "Not published"
                      }
                    />
                  </div>
                  <label className="flex items-center gap-2.5 text-xs text-ash cursor-pointer">
                    <input
                      type="checkbox"
                      data-testid={`admin-review-confirm-${run.runId}`}
                      checked={isReviewed}
                      onChange={(event) => handleReviewChange(run.runId, event.target.checked)}
                    />
                    I have reviewed this run and confirmed the redactions.
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-testid={`admin-publish-${run.runId}`}
                      disabled={!isReviewed}
                      onClick={() => handleRunAction(run.runId, "publish")}
                      className="crypt-btn-primary crypt-btn-sm rounded-xl disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      Publish to History
                    </button>
                    <button
                      ref={(el) => {
                        redactButtonRefs.current[run.runId] = el;
                      }}
                      type="button"
                      data-testid={`admin-redact-${run.runId}`}
                      aria-expanded={isRedactOpen}
                      aria-controls={redactPanelId}
                      onClick={() =>
                        isRedactOpen ? closeRedactForm(true) : openRedactForm(run.runId)
                      }
                      className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                    >
                      Redact
                    </button>
                    <button
                      type="button"
                      data-testid={`admin-hide-${run.runId}`}
                      onClick={() => handleRunAction(run.runId, "hide")}
                      className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                    >
                      Hide (Removed by the owner)
                    </button>
                  </div>
                  <div
                    id={redactPanelId}
                    data-open={isRedactOpen ? "true" : "false"}
                    aria-hidden={!isRedactOpen}
                    inert={!isRedactOpen}
                    className="crypt-collapse !mt-0"
                  >
                    <div className="crypt-collapse__inner">
                      <form
                        data-testid={`admin-redact-form-${run.runId}`}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void submitRedact(run.runId);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape" && isRedactOpen) {
                            event.stopPropagation();
                            closeRedactForm(true);
                          }
                        }}
                        className="mt-3 crypt-panel rounded-xl p-3.5 space-y-2.5 border-[var(--border-engraved)]"
                      >
                        <label
                          htmlFor={`admin-redact-fields-${run.runId}`}
                          className="text-xs text-ash block"
                        >
                          Redaction fields (comma separated): {ALLOWED_REDACTION_FIELDS.join(", ")}
                        </label>
                        <input
                          id={`admin-redact-fields-${run.runId}`}
                          data-testid={`admin-redact-fields-input-${run.runId}`}
                          type="text"
                          value={redactFieldsInput}
                          onChange={(event) => setRedactFieldsInput(event.target.value)}
                          aria-invalid={showRedactError || undefined}
                          aria-describedby={showRedactError ? redactErrorId : undefined}
                          placeholder="logs, diff"
                          className="crypt-input rounded-xl text-xs"
                        />
                        {showRedactError ? (
                          <p
                            id={redactErrorId}
                            role="alert"
                            data-testid={`admin-redact-error-${run.runId}`}
                            className="crypt-enter text-xs text-[var(--state-fail-fg)]"
                          >
                            {redactError}
                          </p>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            data-testid={`admin-redact-submit-${run.runId}`}
                            className="crypt-btn-primary crypt-btn-sm rounded-xl"
                          >
                            Apply redaction
                          </button>
                          <button
                            type="button"
                            data-testid={`admin-redact-cancel-${run.runId}`}
                            onClick={() => closeRedactForm(true)}
                            className="crypt-btn-ghost crypt-btn-sm rounded-xl"
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p data-testid="admin-publish-gate" className="text-xs text-dust">
          Publishing to History requires an explicit Admin review and redaction
          confirmation.
        </p>
        {runActionError ? (
          <p data-testid="admin-run-action-error" className="crypt-enter text-xs text-[var(--state-fail-fg)]">
            {runActionError}
          </p>
        ) : null}
      </section>

      {/* Kill switch */}
      <section
        data-testid="admin-kill-switch"
        className={`crypt-panel crypt-alarm rounded-2xl p-5 space-y-3 border-[var(--crimson-seal-border)] ${
          killAlarmRinging ? "is-ringing" : ""
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-bone">Kill switch</h2>
          <StatusPill
            tone="crimson"
            label="Emergency stop"
            icon={<StateGlyph family="fail" variant="seal-broken" />}
          />
        </div>
        {killCountsKnown ? (
          <p data-testid="admin-kill-switch-counts" className="text-xs text-ash">
            {active} active and {queued} queued runs are affected by a kill-switch
            level.
          </p>
        ) : (
          <p data-testid="admin-kill-switch-unavailable" className="text-xs text-[var(--state-wait-fg)]">
            {KILL_SWITCH_UNAVAILABLE_MESSAGE}
          </p>
        )}
        {sectionErrors.queue ? (
          <p data-testid="admin-queue-error" className="text-xs text-[var(--state-fail-fg)]">
            {sectionErrors.queue}
          </p>
        ) : null}
        {killSwitchResult ? (
          <p data-testid="admin-kill-switch-result" className="crypt-enter text-xs text-[var(--state-risen-fg)]">
            {killSwitchResult}
          </p>
        ) : null}
        <button
          type="button"
          data-testid="admin-open-kill-switch"
          onClick={openKillSwitch}
          className="crypt-btn-danger crypt-btn-sm rounded-xl"
        >
          Open kill switch
        </button>
      </section>

      <KillSwitchModal
        open={killSwitchOpen}
        activeRunCount={active ?? undefined}
        queuedRunCount={queued ?? undefined}
        onClose={() => {
          killSwitchSessionRef.current = null;
          setKillSwitchOpen(false);
        }}
        onConfirm={handleKillSwitchConfirm}
        error={killSwitchError}
      />

      <footer className="pt-2">
        <Link
          href={routes.history()}
          transitionTypes={["ritual-back"]}
          data-testid="admin-history-link"
          className="crypt-btn-ghost px-4 py-2 rounded-xl text-xs"
        >
          History
        </Link>
      </footer>
    </div>
  );
}

export default AdminDashboard;
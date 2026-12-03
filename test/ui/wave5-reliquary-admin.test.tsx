/**
 * Wave 5: Reliquary, History, Replay, Built with Kiro and Admin page states
 * (Tasks 24.8-24.10). Every state is rendered with renderToStaticMarkup (no
 * DOM, no network) or asserted through the exported pure helpers.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ReliquaryView } from "@/components/ReliquaryView";
import type { BeforeAfterRowData } from "@/components/ReliquaryBeforeAfterTable";
import { HistoryList, type HistoryRunItem } from "@/components/HistoryList";
import { ReplayPlayer } from "@/components/ReplayPlayer";
import { BuiltWithKiroView } from "@/components/BuiltWithKiroView";
import { AdminDashboard } from "@/components/AdminDashboard";
import {
  KillSwitchModal,
  killSwitchAffectedSummary,
  killSwitchConfirmationPhrase,
} from "@/components/KillSwitchModal";
import { routes } from "@/lib/ui/run-routes";
import type { EventEnvelope } from "@/lib/events/types";
import type { EvidenceBundle, KiroEvidenceDoc } from "@/lib/evidence/evidence-service";
import {
  executeKillSwitch,
  getPromotionAudit,
  isPromotionAuditPassed,
  listAdminRuns,
  listInviteCodes,
  runAdminAction,
  signInAdmin,
} from "@/lib/ui/admin-api";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

// ---------------------------------------------------------------------------
// Task 24.8: Reliquary states
// ---------------------------------------------------------------------------

const partialRows: BeforeAfterRowData[] = [
  { label: "Build", key: "build", before: { status: "failed" }, after: { status: "passed" } },
  {
    label: "Tests",
    key: "tests_repo",
    before: { status: "failed" },
    after: { status: "failed" },
  },
];

describe("Task 24.8 ReliquaryView: partial outcome lists what works and what does not", () => {
  const html = render(
    <ReliquaryView runId="run-partial" outcome="partial" beforeAfterRows={partialRows} />
  );

  it("renders the partial breakdown with both lists", () => {
    assert.ok(html.includes('data-testid="partial-breakdown"'));
    assert.ok(html.includes('data-testid="partial-works-list"'));
    assert.ok(html.includes('data-testid="partial-does-not-work-list"'));
    assert.ok(html.includes("Build passed"));
    assert.ok(html.includes("Tests failed"));
  });
});

describe("Task 24.8 ReliquaryView: no task merged suppresses the diff", () => {
  const html = render(
    <ReliquaryView
      runId="run-no-merge"
      outcome="not_resurrected"
      diff="diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new"
      tasks={[{ id: "T1", title: "Nothing merged", state: "pending", attempts: 1 }]}
      artifacts={[
        { id: "patch", name: "Patch", fileName: "all.patch", kind: "patch" },
        { id: "certificate", name: "Death Certificate", fileName: "certificate.json", kind: "certificate" },
        { id: "report", name: "Run report", fileName: "report.md", kind: "report" },
      ]}
    />
  );

  it("states there is no diff once in the outcome banner, hides the diff section, and offers only the certificate and report", () => {
    assert.equal(html.split('data-testid="reliquary-no-tasks-merged"').length - 1, 1);
    assert.ok(html.includes("No task merged during this run."));
    assert.ok(
      html.includes("There is no diff; only the Death Certificate and the run report are offered.")
    );
    assert.ok(!html.includes('data-testid="section-diff"'));
    assert.ok(!html.includes('data-testid="reliquary-no-diff"'));
    assert.ok(html.includes('data-testid="artifact-card-certificate"'));
    assert.ok(html.includes('data-testid="artifact-card-report"'));
    assert.ok(!html.includes('data-testid="artifact-card-patch"'));
    assert.ok(!html.includes('data-testid="reliquary-diff-viewer"'));
  });
});

describe("Task 24.8 ReliquaryView: missing deliverable, hidden run, push flag and failed reading", () => {
  it("explains a missing deliverable and points at the event log", () => {
    const html = render(
      <ReliquaryView
        runId="run-missing"
        outcome="resurrected"
        artifacts={[
          { id: "report", name: "Run report", fileName: "report.md", kind: "report", missing: true },
        ]}
      />
    );
    assert.ok(
      html.includes("This file could not be built. The event log is still available.")
    );
  });

  it("renders 'Removed by the owner' when the run is hidden", () => {
    const html = render(<ReliquaryView runId="run-hidden" outcome="resurrected" hidden />);
    assert.ok(html.includes("Removed by the owner"));
    assert.ok(html.includes('data-testid="reliquary-hidden"'));
  });

  it("names the fork and branch and states the source repository is not touched", () => {
    const html = render(
      <ReliquaryView
        runId="run-push"
        outcome="resurrected"
        push={{ enabled: true, targetFork: "owner/fork", branch: "graveyard/run-push" }}
      />
    );
    assert.ok(html.includes('data-testid="reliquary-push-notice"'));
    assert.ok(html.includes("owner/fork"));
    assert.ok(html.includes("graveyard/run-push"));
    assert.ok(html.includes("The source repository is not touched."));
  });

  it("states plainly that the model reading failed verification", () => {
    const html = render(
      <ReliquaryView
        runId="run-report-check"
        outcome="resurrected"
        reportCheck={{ passed: false, failed: true, reading: null }}
      />
    );
    assert.ok(html.includes('data-testid="reliquary-report-check-failed"'));
    assert.ok(html.includes("The model reading failed verification."));
  });
});

// ---------------------------------------------------------------------------
// Task 24.9: History and Replay states
// ---------------------------------------------------------------------------

describe("Task 24.9 HistoryList: loading, error, empty and hidden states", () => {
  it("shows a loading state before any run is loaded", () => {
    const html = render(<HistoryList />);
    assert.ok(html.includes('data-testid="history-loading"'));
    assert.ok(html.includes('data-ui-state="loading"'));
  });

  it("shows a plain error message when the history cannot be read", () => {
    const html = render(<HistoryList initialRuns={[]} initialError="Unable to load recorded runs." />);
    assert.ok(html.includes('data-testid="history-error"'));
    assert.ok(html.includes("Unable to load recorded runs."));
  });

  it("shows the empty state when nothing has been published", () => {
    const html = render(<HistoryList initialRuns={[]} />);
    assert.ok(html.includes('data-testid="history-empty"'));
    assert.ok(html.includes("No recorded runs have been published yet"));
  });

  it("shows 'Removed by the owner' for a hidden run", () => {
    const html = render(
      <HistoryList
        initialRuns={[
          {
            runId: "run-hidden-row",
            repository: "owner/hidden",
            isPublished: true,
            isRemoved: true,
            outcome: "resurrected",
          },
        ]}
      />
    );
    assert.ok(html.includes("Removed by the owner"));
    assert.ok(html.includes('data-ui-state="hidden"'));
  });
});

describe("Task 24.9 HistoryList: every row carries the recorded facts", () => {
  const run: HistoryRunItem = {
    runId: "run-facts",
    repository: "owner/repo",
    sha: "abcdef1234567",
    isPublished: true,
    outcome: "resurrected",
    createdAt: 1700000000000,
    startedAt: 1700000000000,
    endedAt: 1700000065000,
    rolesUsed: ["planner", "builder"],
    engineVersion: "7f5f8996",
    mode: "live",
    beforeBuildStatus: "failed",
    afterBuildStatus: "passed",
  };
  const html = render(<HistoryList initialRuns={[run]} />);

  it("renders repository, short SHA, date, outcome, wall time and label", () => {
    assert.ok(html.includes('data-testid="history-run-repo"'));
    assert.ok(html.includes("owner/repo"));
    assert.ok(html.includes("@abcdef1"));
    assert.ok(html.includes('data-testid="history-run-date"'));
    assert.ok(html.includes("Resurrected"));
    assert.ok(html.includes('data-testid="history-run-duration"'));
    assert.ok(html.includes("1m 5s"));
    assert.ok(html.includes("Recorded live run"));
  });

  it("renders roles, build status, mode and engine version", () => {
    assert.ok(html.includes('data-testid="history-run-roles"'));
    assert.ok(html.includes("planner, builder"));
    assert.ok(html.includes('data-testid="history-run-build-status"'));
    assert.ok(html.includes("before failed -&gt; after passed"));
    assert.ok(html.includes('data-testid="history-run-mode"'));
    assert.ok(html.includes('data-testid="history-run-engine"'));
    assert.ok(html.includes("7f5f8996"));
  });
});
describe("Task 24.9 HistoryList: a missing mode is not labelled live", () => {
  it("omits the mode line (no 'not recorded' grid) when the record has no mode", () => {
    const html = render(
      <HistoryList
        initialRuns={[
          {
            runId: "run-no-mode",
            repository: "owner/repo",
            outcome: "resurrected",
            createdAt: 1700000000000,
          },
        ]}
      />
    );
    // A field that was not recorded is omitted, never a "not recorded" grid.
    assert.ok(!html.includes("Mode not recorded"));
    assert.ok(!html.includes("Recorded live run"));
    assert.ok(!html.includes('data-testid="history-run-mode"'));
    // With no recorded facts at all, one quiet line stands in for the grid.
    assert.ok(html.includes("Run details not recorded for this run"));
  });

  it("reads engine version from metadata.engineSha in History cards", () => {
    const html = render(
      <HistoryList
        initialRuns={[
          {
            runId: "run-engine-sha",
            repository: "owner/repo",
            outcome: "resurrected",
            createdAt: 1700000000000,
            metadata: { engineSha: "abc123def4567890" },
          },
        ]}
      />
    );
    assert.ok(html.includes('data-testid="history-run-engine"'));
    assert.ok(html.includes("abc123def456"));
  });

  it("still shows 'Recorded live run' when the record explicitly says live", () => {
    const html = render(
      <HistoryList
        initialRuns={[
          {
            runId: "run-live",
            repository: "owner/repo",
            outcome: "resurrected",
            createdAt: 1700000000000,
            mode: "live",
          },
        ]}
      />
    );
    assert.ok(html.includes("Recorded live run"));
  });
});

function ev(seq: number, ts: number, kind: string, data: Record<string, unknown> = {}): EventEnvelope {
  return {
    runId: "run-replay",
    seq,
    ts,
    kind: kind as EventEnvelope["kind"],
    actor: "system",
    data: { refs: [], ...data },
  };
}

describe("Task 24.9 ReplayPlayer: clocks, shortened waits, redaction, ended and killed states", () => {
  it("shows both replay time and original time", () => {
    const html = render(
      <ReplayPlayer runId="run-clocks" initialEvents={[ev(1, 1700000001000, "skeleton.tool_call")]} />
    );
    assert.ok(html.includes('data-testid="replay-time"'));
    assert.ok(html.includes("Replay time:"));
    assert.ok(html.includes('data-testid="original-time"'));
    assert.ok(html.includes("Original time:"));
  });

  it("labels every shortened wait interval", () => {
    const html = render(
      <ReplayPlayer
        runId="run-wait"
        initialEvents={[ev(1, 1700000000000, "skeleton.tool_call"), ev(2, 1700000060000, "skeleton.tool_call")]}
      />
    );
    assert.ok(html.includes('data-testid="shortened-wait-label"'));
    assert.ok(html.includes("Shortened wait"));
  });

  it("renders 'Redacted by the owner' at an admin.redaction event", () => {
    const html = render(
      <ReplayPlayer
        runId="run-redact"
        initialEvents={[ev(1, 1700000001000, "skeleton.tool_call"), ev(2, 1700000002000, "admin.redaction")]}
      />
    );
    assert.ok(html.includes('data-testid="redaction-label"'));
    assert.ok(html.includes("Redacted by the owner"));
  });

  it("shows the ended state with a link to the Reliquary", () => {
    const html = render(
      <ReplayPlayer
        runId="run-ended"
        initialEvents={[ev(1, 1700000001000, "skeleton.tool_call"), ev(2, 1700000002000, "run.done")]}
      />
    );
    assert.ok(html.includes('data-testid="replay-ended-state"'));
    assert.ok(html.includes("Run ended"));
    assert.ok(html.includes('data-testid="replay-reliquary-link"'));
    assert.ok(html.includes("/runs/run-ended/relic"));
  });

  it("labels the last stored event as the point where a killed run was stopped", () => {
    const html = render(
      <ReplayPlayer
        runId="run-killed"
        initialEvents={[ev(1, 1700000001000, "skeleton.tool_call"), ev(2, 1700000002000, "admin.kill")]}
      />
    );
    assert.ok(html.includes('data-testid="run-stopped-label"'));
    assert.ok(html.includes("Point where the run was stopped"));
  });

  it("renders a plain-English error state when the event log cannot be read", () => {
    const html = render(
      <ReplayPlayer runId="run-broken" initialEvents={[]} initialError="Unable to read event log." />
    );
    assert.ok(html.includes('data-testid="replay-error"'));
    assert.ok(html.includes("Unable to read event log."));
  });
});
// ---------------------------------------------------------------------------
// Task 24.10: Built with Kiro page
// ---------------------------------------------------------------------------

const emptyBuild: KiroEvidenceDoc = {
  schemaVersion: "v1",
  generatedFromSha: "",
  specs: [],
  steering: [],
  hooks: [],
  agents: [],
  commitLinks: [],
};

describe("Task 24.10 BuiltWithKiroView: evidence and 'None found' fallbacks", () => {
  it("renders the evidence sections when the bundle carries them", () => {
    const bundle: EvidenceBundle = {
      build: {
        ...emptyBuild,
        generatedFromSha: "abc1234",
        specs: [{ path: ".kiro/specs/resurrection/design.md", name: "resurrection" }],
        agents: [
          {
            path: "lib/agents/templates/planner.md",
            name: "planner",
            description: "Planner Skeleton",
            tools: ["read"],
            excludedTools: ["shell"],
            permissions: [],
          },
        ],
      },
      recentRuns: [
        {
          runId: "run-1",
          repository: "owner/repo",
          outcome: "resurrected",
          date: "2026-01-01T00:00:00.000Z",
          skeletons: [
            {
              role: "builder",
              agentName: "soul-stitcher",
              modelId: "claude-sonnet-5.5",
              kiroCliVersion: "3.1.0",
              sessionId: "sess-1",
              timestamp: 1700000000000,
            },
          ],
        },
      ],
    };
    const html = render(<BuiltWithKiroView bundle={bundle} />);
    assert.ok(html.includes('data-testid="built-with-kiro-view"'));
    assert.ok(html.includes('data-testid="built-with-kiro-evidence"'));
    assert.ok(html.includes("resurrection"));
    assert.ok(html.includes("soul-stitcher"));
  });

  it("shows 'None found' for every section whose source file is missing", () => {
    const html = render(<BuiltWithKiroView bundle={{ build: emptyBuild, recentRuns: [] }} />);
    assert.ok(html.includes("None found"));
    assert.ok(html.includes('data-testid="built-with-kiro-missing-sources"'));
  });
});

// ---------------------------------------------------------------------------
// Task 24.10: Admin page states
// ---------------------------------------------------------------------------

describe("Task 24.10 AdminDashboard: unauthenticated renders only the sign-in state", () => {
  const html = render(<AdminDashboard authenticated={false} />);

  it("shows the sign-in state and nothing else", () => {
    assert.ok(html.includes('data-testid="admin-signin"'));
    assert.ok(html.includes("Admin sign-in"));
    assert.ok(!html.includes('data-testid="admin-invite-codes"'));
    assert.ok(!html.includes('data-testid="admin-runs"'));
    assert.ok(!html.includes('data-testid="admin-kill-switch"'));
    assert.ok(!html.includes('data-testid="admin-production-mode"'));
    assert.ok(!html.includes("Removed by the owner"));
  });
});
describe("Task 24.10 AdminDashboard: authenticated states", () => {
  it("shows the empty invite-code state and the production lock (Req 44.14)", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[]}
        promotionAudit={{ present: false, verified: false }}
      />
    );
    assert.ok(html.includes('data-testid="admin-dashboard"'));
    assert.ok(html.includes('data-testid="admin-invite-empty"'));
    assert.ok(html.includes("No invite codes have been created yet."));
    assert.ok(html.includes('data-testid="admin-production-lock"'));
    assert.ok(html.includes("Production mode is locked"));
    assert.ok(html.includes("signed pre-promotion audit record"));
    assert.ok(!html.includes('data-testid="admin-production-unlocked"'));
  });

  it("keeps production mode locked to deployment configuration even with a verified audit", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[]}
        promotionAudit={{ present: true, verified: true, actor: "owner", signedAt: 1700000000000 }}
      />
    );
    assert.ok(html.includes('data-testid="admin-production-unlocked"'));
    assert.ok(!html.includes('data-testid="admin-production-lock"'));
    assert.ok(
      html.includes("Switching to production mode is done in the deployment configuration.")
    );
    const toggle = html.match(/<button[^>]*data-testid="admin-production-toggle"[^>]*>/);
    assert.ok(toggle, "production toggle must render");
    assert.ok(/\sdisabled(=|\s|>)/.test(toggle[0]), "production toggle must stay disabled");
  });

  it("directs the Owner to the Kiro portal when probe P15 is unavailable", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[]}
        probeP15={{ getUsageAdvertised: false }}
      />
    );
    assert.ok(html.includes('data-testid="admin-p15-credit-note"'));
    assert.ok(html.includes("_kiro/account/getUsage"));
    assert.ok(html.includes("Kiro portal"));
  });

  it("gates History publish behind an explicit review confirmation and offers hide", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[{ codeHash: "abc12345", allowedRunCount: 3, usedRunCount: 1 }]}
        runs={[
          {
            runId: "run-done",
            repository: "owner/repo",
            phase: "done",
            outcome: "resurrected",
            isPublished: false,
            isRemoved: false,
          },
        ]}
      />
    );
    assert.ok(html.includes('data-testid="admin-invite-code-item"'));
    assert.ok(html.includes('data-testid="admin-publish-gate"'));
    assert.ok(html.includes("explicit Admin review and redaction confirmation"));
    const publish = html.match(/<button[^>]*data-testid="admin-publish-run-done"[^>]*>/);
    assert.ok(publish, "publish button must render");
    assert.ok(/\sdisabled(=|\s|>)/.test(publish[0]), "publish must be gated behind review");
    assert.ok(html.includes('data-testid="admin-redact-run-done"'));
    assert.ok(html.includes('data-testid="admin-hide-run-done"'));
    assert.ok(html.includes("Removed by the owner"));
  });
});
// ---------------------------------------------------------------------------
// Task 24.10: Kill switch modal
// ---------------------------------------------------------------------------

describe("Task 24.10 KillSwitchModal: three levels with typed confirmation counts", () => {
  const html = render(<KillSwitchModal open activeRunCount={2} queuedRunCount={3} />);

  it("renders all three levels with their blast radius", () => {
    assert.ok(html.includes('data-testid="kill-switch-level-pause_new_runs"'));
    assert.ok(html.includes('data-testid="kill-switch-level-stop_gracefully"'));
    assert.ok(html.includes('data-testid="kill-switch-level-hard_kill"'));
    assert.ok(html.includes("New runs are not admitted"));
    assert.ok(html.includes("end at their next tool boundary"));
    assert.ok(html.includes("worktrees are kept"));
    assert.ok(html.includes("terminated immediately"));
    assert.ok(html.includes("Affects 3 queued runs"));
    assert.ok(html.includes("Affects 2 running runs; 3 queued runs stay queued."));
    assert.ok(html.includes("Affects 2 active and 3 queued runs."));
  });

  it("requires the exact typed phrase and disables confirmation until it matches", () => {
    assert.ok(html.includes('data-testid="kill-switch-confirmation-input"'));
    const confirm = html.match(/<button[^>]*data-testid="kill-switch-confirm"[^>]*>/);
    assert.ok(confirm, "confirm button must render");
    assert.ok(/disabled/.test(confirm[0]), "confirm must be disabled until the phrase is typed");
    assert.equal(killSwitchConfirmationPhrase("pause_new_runs", 2, 3), "PAUSE 3 QUEUED");
    assert.equal(killSwitchConfirmationPhrase("stop_gracefully", 2, 3), "STOP 2 RUNNING");
    assert.equal(killSwitchConfirmationPhrase("hard_kill", 2, 3), "KILL 2 ACTIVE 3 QUEUED");
    assert.match(killSwitchAffectedSummary("hard_kill", 1, 1), /1 active and 1 queued run/);
  });

  it("renders nothing when closed", () => {
    assert.equal(render(<KillSwitchModal open={false} />), "");
  });
});
describe("AdminDashboard kill-switch counts", () => {
  it("shows 'Affected run count unavailable' and no zero default when counts are unknown", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[]}
      />
    );
    assert.ok(html.includes('data-testid="admin-kill-switch-unavailable"'));
    assert.ok(html.includes("Affected run count unavailable"));
    assert.ok(!html.includes('data-testid="admin-kill-switch-counts"'));
    // The modal must not open with a zeroed blast radius.
    assert.ok(!html.includes('data-testid="kill-switch-modal"'));
  });

  it("shows the provided counts when they are known", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[]}
        activeRunCount={4}
        queuedRunCount={2}
      />
    );
    assert.ok(html.includes('data-testid="admin-kill-switch-counts"'));
    assert.ok(html.includes("4 active and 2 queued runs"));
    assert.ok(!html.includes('data-testid="admin-kill-switch-unavailable"'));
  });
});

// ---------------------------------------------------------------------------
// Task 24.10: route helpers
// ---------------------------------------------------------------------------

describe("Task 24.10 run-routes: Built with Kiro and Admin helpers", () => {
  it("returns the real page paths", () => {
    assert.equal(routes.builtWithKiro(), "/built-with-kiro");
    assert.equal(routes.admin(), "/admin");
  });
// ---------------------------------------------------------------------------
// Admin API wiring: typed fetch wrappers and the dashboard actions
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Admin API wiring: sign-in", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs the admin token to /api/admin/session", async () => {
    const calls = stubFetch(() =>
      jsonResponse({ ok: true, authenticated: true, actor: { id: "owner", role: "owner" } })
    );
    const result = await signInAdmin("secret-token");
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/admin/session");
    assert.equal(calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { token: "secret-token" });
  });

  it("keeps the sign-in state and shows the error when sign-in fails", async () => {
    stubFetch(() => jsonResponse({ ok: false, error: "invalid_credentials" }, 401));
    const result = await signInAdmin("wrong");
    assert.equal(result.ok, false);
    const message = result.ok ? "" : result.message;
    assert.equal(message, "invalid_credentials");

    const html = render(<AdminDashboard authenticated={false} signInError={message} />);
    assert.ok(html.includes('data-testid="admin-signin"'));
    assert.ok(html.includes('data-testid="admin-signin-error"'));
    assert.ok(html.includes("invalid_credentials"));
    // The dashboard never leaves the sign-in state on a failed sign-in.
    assert.ok(!html.includes('data-testid="admin-dashboard"'));
  });
});
describe("Admin API wiring: non-2xx responses are failures", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns ok:false for a non-2xx response", async () => {
    stubFetch(() => jsonResponse({ ok: false, error: "boom" }, 500));
    const result = await listInviteCodes();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 500);
      assert.equal(result.message, "boom");
    }
  });

  it("treats an unreadable promotion audit as missing (fail closed)", async () => {
    stubFetch(() => jsonResponse({ ok: false, error: "admin_auth_unconfigured" }, 503));
    const audit = await getPromotionAudit();
    assert.equal(audit.ok, false);
    // A failed audit read is rendered as the production lock, never as unlocked.
    const html = render(
      <AdminDashboard authenticated actor={{ id: "owner", role: "owner" }} inviteCodes={[]} runs={[]} />
    );
    assert.ok(html.includes('data-testid="admin-production-lock"'));
    assert.ok(!html.includes('data-testid="admin-production-unlocked"'));
    const toggle = html.match(/<button[^>]*data-testid="admin-production-toggle"[^>]*>/);
    assert.ok(toggle, "production toggle must render");
    assert.ok(/\sdisabled(=|\s|>)/.test(toggle[0]), "production toggle must be disabled");
  });
});

describe("Admin API wiring: run actions", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends the correct method, URL and body for publish, redact and hide", async () => {
    const cases: Array<{ action: "publish" | "redact" | "hide"; runId: string }> = [
      { action: "publish", runId: "run-pub" },
      { action: "redact", runId: "run-red" },
      { action: "hide", runId: "run-hide" },
    ];
    for (const { action, runId } of cases) {
      const calls = stubFetch(() => jsonResponse({ ok: true, action }));
      const result = await runAdminAction(runId, { action });
      assert.equal(result.ok, true);
      assert.equal(calls[0].url, `/api/admin/runs/${runId}`);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { action });
    }
  });
});

describe("Admin API wiring: kill switch", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends the selected level and typed confirmation phrase", async () => {
    const calls = stubFetch(() => jsonResponse({ ok: true, result: { executed: true } }));
    const phrase = "KILL 2 ACTIVE 3 QUEUED";
    const result = await executeKillSwitch("hard_kill", phrase);
    assert.equal(result.ok, true);
    assert.equal(calls[0].url, "/api/admin/kill-switch");
    assert.equal(calls[0].init?.method, "POST");
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    assert.equal(body.level, "hard_kill");
    assert.equal(body.confirmed, true);
    assert.equal(body.confirm, phrase);
  });
});

describe("Built with Kiro page reads runs in-process (no server fetch)", () => {
  const ROOT = process.cwd();
  const pageSource = fs.readFileSync(
    path.join(ROOT, "app/built-with-kiro/page.tsx"),
    "utf8"
  );

  it("does not fetch over HTTP from the server page", () => {
    assert.ok(!/\bfetch\s*\(/.test(pageSource), "page must not call fetch");
    assert.ok(!/loadEvidenceBundle\([^)]*fetch/.test(pageSource));
  });

  it("does not read request headers to build a base URL", () => {
    assert.ok(!/next\/headers/.test(pageSource), "page must not import next/headers");
    assert.ok(!/buildRequestBaseUrl/.test(pageSource));
    assert.ok(!/x-forwarded-proto/.test(pageSource));
  });

  it("lists the published runs in-process via the shared helper", () => {
    assert.ok(/listPublishedRuns/.test(pageSource));
    assert.ok(/resolveRunStore/.test(pageSource));
    assert.ok(/resolveEventStore/.test(pageSource));
  });

  it("wraps the in-process run lookup in try/catch and falls back to an empty list", () => {
    // A run-store error must not fail the whole page: the lookup is guarded and the
    // fallback is an empty list (never an HTTP request).
    assert.ok(/try\s*\{[\s\S]*listPublishedRuns[\s\S]*\}\s*catch/.test(pageSource));
    assert.ok(/catch\s*\{\s*recentRuns\s*=\s*\[\]/.test(pageSource));
    assert.ok(!/\bfetch\s*\(/.test(pageSource), "fallback must not fetch over HTTP");
  });
});

describe("Admin API wiring: the dashboard loads the admin run list", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("requests /api/admin/runs (not /api/history) after sign-in", async () => {
    const calls = stubFetch((url) => {
      if (url === "/api/admin/session") {
        return jsonResponse({ ok: true, authenticated: true, actor: { id: "owner", role: "owner" } });
      }
      if (url === "/api/admin/runs") {
        return jsonResponse({
          ok: true,
          runs: [
            {
              runId: "run-unpublished",
              repository: "owner/repo",
              outcome: "resurrected",
              phase: "done",
              createdAt: 1700000000000,
              isPublished: false,
              isRemoved: false,
              reviewed: false,
            },
          ],
        });
      }
      return jsonResponse({ ok: false, error: "unexpected_url" }, 500);
    });

    const signIn = await signInAdmin("secret-token");
    assert.equal(signIn.ok, true);

    const runs = await listAdminRuns();
    assert.equal(runs.ok, true);
    assert.equal(runs.ok && runs.data.length, 1);
    assert.equal(runs.ok && runs.data[0].runId, "run-unpublished");

    const urls = calls.map((call) => call.url);
    assert.ok(urls.includes("/api/admin/runs"));
    assert.ok(!urls.includes("/api/history"));
  });

  it("uses the server reviewed flag as the initial review state", () => {
    const html = render(
      <AdminDashboard
        authenticated
        actor={{ id: "owner", role: "owner" }}
        inviteCodes={[]}
        runs={[
          {
            runId: "run-reviewed",
            repository: "owner/repo",
            phase: "done",
            outcome: "resurrected",
            isPublished: false,
            isRemoved: false,
            reviewed: true,
          },
        ]}
      />
    );
    const publish = html.match(/<button[^>]*data-testid="admin-publish-run-reviewed"[^>]*>/);
    assert.ok(publish, "publish button must render");
    assert.ok(!/\sdisabled(=|\s|>)/.test(publish[0]), "a reviewed run must be publishable");
    const checkbox = html.match(/<input[^>]*data-testid="admin-review-confirm-run-reviewed"[^>]*>/);
    assert.ok(checkbox, "review checkbox must render");
    assert.ok(/checked(=|\s|>)/.test(checkbox[0]), "the server reviewed flag must pre-check the box");
  });
});
});
describe("Admin production lock reads the promotion gate, not the signature alone", () => {
  it("treats a signed record without a passing G1 audit as not passed", () => {
    assert.equal(isPromotionAuditPassed({ present: true, verified: true }), false);
    assert.equal(
      isPromotionAuditPassed({ present: true, verified: true, gate: { g1Passed: false } }),
      false
    );
  });

  it("passes only when the record is present, signed and the gate reports a passing G1 audit", () => {
    assert.equal(
      isPromotionAuditPassed({ present: true, verified: true, gate: { g1Passed: true } }),
      true
    );
    assert.equal(
      isPromotionAuditPassed({ present: true, verified: false, gate: { g1Passed: true } }),
      false
    );
    assert.equal(isPromotionAuditPassed(null), false);
  });
});

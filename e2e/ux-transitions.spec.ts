import * as fs from "node:fs";
import { chromium, expect, test, type APIRequestContext, type Page } from "@playwright/test";

const bundledBrowserExists = fs.existsSync(chromium.executablePath());
const fallbackExecutablePath = !bundledBrowserExists
  ? ["/usr/bin/chromium", "/usr/bin/google-chrome"].find((p) => fs.existsSync(p))
  : undefined;

if (fallbackExecutablePath) {
  test.use({
    launchOptions: {
      executablePath: fallbackExecutablePath,
    },
  });
}

function attachErrorListeners(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  return { pageErrors, consoleErrors };
}

async function expectCryptNavTransitionName(page: Page, expectedState: string) {
  const cryptNav = page.locator('[data-ui-element="crypt-nav"]');
  await expect(cryptNav).toBeVisible();
  await expect(cryptNav).toHaveAttribute("data-ui-state", expectedState);
  await expect(cryptNav).toHaveCSS("view-transition-name", "crypt-nav");
}

async function stepSimRun(
  request: APIRequestContext,
  runId: string,
  step: string
) {
  const res = await request.post("/api/debug/sim", {
    headers: { "x-admin-token": "e2e-admin-token" },
    data: { action: "step_run", runId, step },
  });
  expect(res.ok()).toBe(true);
  return res.json();
}

test.describe("UX Transitions, Interactive Controls & Reduced Motion", () => {
  test("cross-page navigation preserves crypt-nav view-transition-name across Gate, History, Replay, Reliquary, and Built with Kiro", async ({
    page,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorListeners(page);

    // Instrument the View Transitions API before any navigation. The wrapper
    // delegates to the real `document.startViewTransition` (so real transitions
    // still run) and records each invocation plus any directional `types` passed
    // through the `{ update, types }` options object. Counts accumulate in
    // sessionStorage so client-side <Link> navigations are all captured.
    await page.addInitScript(() => {
      const proto = Document.prototype as unknown as {
        startViewTransition?: (options?: unknown) => unknown;
      };
      const w = window as unknown as { __vtSupported?: boolean };
      w.__vtSupported = typeof proto.startViewTransition === "function";

      const readCalls = (): { types: string[] | null }[] => {
        try {
          const raw = window.sessionStorage.getItem("__vtCalls");
          return raw ? (JSON.parse(raw) as { types: string[] | null }[]) : [];
        } catch {
          return [];
        }
      };
      const writeCalls = (calls: { types: string[] | null }[]) => {
        try {
          window.sessionStorage.setItem("__vtCalls", JSON.stringify(calls));
        } catch {
          /* ignore storage failures */
        }
      };

      if (w.__vtSupported) {
        const original = proto.startViewTransition!;
        proto.startViewTransition = function (
          this: Document,
          options?: unknown
        ): unknown {
          let types: string[] | null = null;
          if (options && typeof options === "object") {
            const maybeTypes = (options as { types?: unknown }).types;
            if (Array.isArray(maybeTypes)) {
              types = maybeTypes.filter(
                (t): t is string => typeof t === "string"
              );
            }
          }
          const calls = readCalls();
          calls.push({ types });
          writeCalls(calls);
          return original.call(this, options);
        };
      }
    });

    // 1. Gate (/)
    await page.goto("/");
    await expect(page.getByTestId("gate-view")).toBeVisible();
    await expectCryptNavTransitionName(page, "gate");

    // 2. Gate -> History (/history)
    await page.locator('[data-nav-link="history"]').click();
    await expect(page).toHaveURL(/\/history$/);
    await expect(page.getByTestId("history-run-live-gulp-plumber-t40")).toBeVisible();
    await expectCryptNavTransitionName(page, "history");

    // 3. History -> Replay (/replay/live-gulp-plumber-t40)
    await page.getByTestId("history-replay-link-live-gulp-plumber-t40").click();
    await expect(page).toHaveURL(/\/replay\/live-gulp-plumber-t40$/);
    await expect(page.getByTestId("replay-banner")).toBeVisible();
    await expect(page.getByTestId("replay-reliquary-link")).toBeVisible();
    await expectCryptNavTransitionName(page, "replay");

    // 4. Replay -> Reliquary (/runs/live-gulp-plumber-t40/relic)
    await page.getByTestId("replay-reliquary-link").click();
    await expect(page).toHaveURL(/\/runs\/live-gulp-plumber-t40\/relic$/);
    await expect(page.getByTestId("reliquary-outcome-banner")).toBeVisible();
    await expectCryptNavTransitionName(page, "relic");

    // 5. Reliquary -> Built with Kiro (/built-with-kiro)
    await page.locator('[data-nav-link="built-with-kiro"]').click();
    await expect(page).toHaveURL(/\/built-with-kiro$/);
    await expect(page.getByTestId("built-with-kiro-view")).toBeVisible();
    await expectCryptNavTransitionName(page, "built-with-kiro");

    // 6. Cross-page <Link> navigation actually drove the View Transitions API:
    //    at least one transition fired and a directional type was observed.
    const viewTransitions = await page.evaluate(() => {
      let calls: { types: string[] | null }[] = [];
      try {
        calls = JSON.parse(window.sessionStorage.getItem("__vtCalls") || "[]");
      } catch {
        calls = [];
      }
      return {
        supported: Boolean(
          (window as unknown as { __vtSupported?: boolean }).__vtSupported
        ),
        calls,
      };
    });

    // Chromium (the only engine we run) supports the View Transitions API, so an
    // unsupported browser must fail loudly instead of passing vacuously.
    expect(viewTransitions.supported).toBe(true);
    expect(viewTransitions.calls.length).toBeGreaterThan(0);
    const directionalTypes = viewTransitions.calls.flatMap(
      (call) => call.types ?? []
    );
    expect(
      directionalTypes.some(
        (type) => type === "ritual-forward" || type === "ritual-back"
      )
    ).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("Gate suggestion fill drives focus and SealBadge states, and History clear/reset controls restore results", async ({
    page,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorListeners(page);

    await page.goto("/");
    await expect(page.getByTestId("health-badge-text")).toHaveText("Live runs: open");

    const repoInput = page.getByTestId("repo-url-input");
    const inviteInput = page.getByTestId("invite-code-input");
    const diagnoseBtn = page.getByTestId("submit-diagnose-autopsy");
    const suggestionBtn = page.getByTestId("gate-suggestion-floatdrop/gulp-plumber");
    const sealBadge = page.locator('[data-testid="submit-start-run"] [data-seal-badge]');

    // Initial empty state: sealed (neither is-sealing nor is-unsealing)
    await expect(suggestionBtn).toHaveAttribute("aria-pressed", "false");
    await expect(sealBadge).toBeVisible();
    await expect(sealBadge).not.toHaveClass(/is-sealing/);
    await expect(sealBadge).not.toHaveClass(/is-unsealing/);

    // Selecting a suggested repository updates input, aria-pressed, focuses Diagnose, and transitions SealBadge -> is-sealing
    await suggestionBtn.click();
    await expect(repoInput).toHaveValue("https://github.com/floatdrop/gulp-plumber");
    await expect(suggestionBtn).toHaveAttribute("aria-pressed", "true");
    await expect(diagnoseBtn).toBeFocused();
    await expect(sealBadge).toHaveClass(/is-sealing/);
    await expect(sealBadge).not.toHaveClass(/is-unsealing/);

    // Providing an invite code alongside valid repo transitions SealBadge -> is-unsealing
    await inviteInput.fill("sample-invite-code");
    await expect(sealBadge).toHaveClass(/is-unsealing/);
    await expect(sealBadge).not.toHaveClass(/is-sealing/);

    // Clearing both inputs resets suggestion selection and returns SealBadge -> sealed
    await inviteInput.fill("");
    await repoInput.fill("");
    await expect(suggestionBtn).toHaveAttribute("aria-pressed", "false");
    await expect(sealBadge).not.toHaveClass(/is-sealing/);
    await expect(sealBadge).not.toHaveClass(/is-unsealing/);

    // History search clear & filtered-empty reset controls
    await page.locator('[data-nav-link="history"]').click();
    await expect(page).toHaveURL(/\/history$/);
    const recordedRow = page.getByTestId("history-run-live-gulp-plumber-t40");
    await expect(recordedRow).toBeVisible();

    const searchInput = page.getByRole("searchbox", { name: "Filter recorded history" });
    await searchInput.fill("gulp-plumber");
    const clearSearchBtn = page.getByTestId("history-clear-search");
    await expect(clearSearchBtn).toBeVisible();
    await expect(recordedRow).toBeVisible();

    await clearSearchBtn.click();
    await expect(searchInput).toHaveValue("");
    await expect(clearSearchBtn).toHaveCount(0);

    const allFilterBtn = page.getByRole("button", { name: /^All \(/ });
    const partialFilterBtn = page.getByRole("button", { name: "Partial", exact: true });

    // With the "All" filter still active, a non-matching query hides every row
    // and the Clear control restores the recorded row without touching filters.
    await expect(allFilterBtn).toHaveAttribute("aria-pressed", "true");
    await searchInput.fill("no-matching-repository-xyz");
    await expect(recordedRow).toHaveCount(0);
    await expect(clearSearchBtn).toBeVisible();
    await clearSearchBtn.click();
    await expect(searchInput).toHaveValue("");
    await expect(recordedRow).toBeVisible();

    // "Partial" filter + a non-matching query -> Reset filters restores all rows.
    await partialFilterBtn.click();
    await expect(partialFilterBtn).toHaveAttribute("aria-pressed", "true");

    await searchInput.fill("no-matching-repository-xyz");
    await expect(recordedRow).toHaveCount(0);
    const resetFiltersBtn = page.getByTestId("history-reset-filters");
    await expect(resetFiltersBtn).toBeVisible();

    await resetFiltersBtn.click();
    await expect(searchInput).toHaveValue("");
    await expect(allFilterBtn).toHaveAttribute("aria-pressed", "true");
    await expect(recordedRow).toBeVisible();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("Replay event row click seeks cursor and stage/roster focus pins unpin on Escape", async ({
    page,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorListeners(page);

    await page.goto("/replay/live-gulp-plumber-t40");
    const stagePanel = page.getByTestId("replay-stage-panel");
    // ReplayStage no longer renders a duplicate timeline or event panel inside
    // the stage panel, so the stage and the lower deck share one cursor.
    await expect(stagePanel.getByTestId("replay-timeline")).toHaveCount(0);
    await expect(page.getByTestId("event-panel")).toHaveCount(0);
    await expect(page.getByTestId("replay-event-66")).toBeVisible();
    await expect(page.getByTestId("replay-event-66")).toHaveAttribute("data-cursor", "true");
    await expect(page.getByTestId("replay-event-count")).toContainText("66 / 66");

    // Clicking an earlier event row jumps the shared cursor.
    const event10 = page.getByTestId("replay-event-10");
    await event10.getByTestId("event-summary").click();
    await expect(event10).toHaveAttribute("data-cursor", "true");
    await expect(page.getByTestId("replay-event-11")).toHaveCount(0);
    await expect(page.getByTestId("replay-event-count")).toContainText("10 / 66");

    // Return cursor to end so all stage plots & roster members are present
    await page.getByTestId("replay-jump-end").click();
    await expect(page.getByTestId("replay-event-count")).toContainText("66 / 66");
    await expect(page.getByTestId("replay-event-66")).toHaveAttribute("data-cursor", "true");

    // Pin Altar via crypt-altar-pin-btn and unpin with Escape
    const altarPinBtn = page.getByTestId("crypt-altar-pin-btn");
    const altarSlot = page.getByTestId("crypt-altar-slot");
    const necromancerRow = page.getByTestId("roster-row-necromancer");
    await altarPinBtn.focus();
    await altarPinBtn.click();
    await expect(altarSlot).toHaveAttribute("data-pinned", "true");
    await expect(altarPinBtn).toHaveAttribute("aria-pressed", "true");
    await expect(necromancerRow).toHaveAttribute("data-pinned", "true");
    await expect(necromancerRow).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(altarSlot).toHaveAttribute("data-pinned", "false");
    await expect(altarPinBtn).toHaveAttribute("aria-pressed", "false");
    await expect(necromancerRow).toHaveAttribute("data-pinned", "false");
    await expect(necromancerRow).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toHaveCount(0);

    // Pin a resident inside a ReplayStage plot slot and unpin with Escape
    const plotSlotWithResident = page
      .locator('[data-testid^="crypt-plot-slot-"]:has([data-resident-id])')
      .first();
    await expect(plotSlotWithResident).toBeVisible();
    const residentBtn = plotSlotWithResident.locator("[data-resident-id]").first();
    await residentBtn.click();
    await expect(plotSlotWithResident).toHaveAttribute("data-pinned", "true");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(plotSlotWithResident).toHaveAttribute("data-pinned", "false");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toHaveCount(0);

    // Pin a resident/skeleton in Roster and unpin with Escape
    const retiredToggle = page.getByTestId("roster-group-toggle-retired");
    if (
      (await retiredToggle.count()) > 0 &&
      (await retiredToggle.getAttribute("aria-expanded")) === "false"
    ) {
      await retiredToggle.click();
    }
    const memberRow = page
      .locator(
        '[data-testid="roster-panel"] [data-testid^="roster-row-"]:not([data-testid="roster-row-necromancer"])'
      )
      .first();
    await expect(memberRow).toBeVisible();
    await memberRow.click();
    await expect(memberRow).toHaveAttribute("data-pinned", "true");
    await expect(memberRow).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(memberRow).toHaveAttribute("data-pinned", "false");
    await expect(memberRow).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("replay-stage-pin-indicator")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("Reliquary output modal Escape/focus restoration, Kiro handoff copy, and Pact add-task collapse focus", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { pageErrors, consoleErrors } = attachErrorListeners(page);

    // 1. Reliquary View output modal + Escape + focus restoration
    await page.goto("/runs/live-gulp-plumber-t40/relic");
    await expect(page.getByTestId("before-after-table")).toBeVisible();

    const viewOutputBtn = page.getByTestId("view-output-install-before");
    await viewOutputBtn.click();

    const modal = page.getByTestId("output-modal");
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute("role", "dialog");
    await expect(page.getByTestId("close-output-modal")).toBeFocused();

    // Copy feedback inside the open modal (clipboard permissions are already
    // granted on this context), asserted before the modal is dismissed.
    const copyOutputBtn = modal.getByTestId("copy-output-button");
    await copyOutputBtn.click();
    await expect(copyOutputBtn).toHaveAttribute("data-copy-status", "copied");
    await expect(copyOutputBtn).toHaveText("Copied");

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(viewOutputBtn).toBeFocused();

    // 2. OpenInKiroHandoff starts collapsed, expands via toggle, and copies all commands cleanly
    const handoffToggle = page.getByTestId("open-in-kiro-toggle");
    const handoffBody = page.getByTestId("open-in-kiro-body");
    await expect(handoffToggle).toHaveAttribute("aria-expanded", "false");
    await expect(handoffBody).toHaveAttribute("data-open", "false");

    await handoffToggle.click();
    await expect(handoffToggle).toHaveAttribute("aria-expanded", "true");
    await expect(handoffBody).toHaveAttribute("data-open", "true");

    const copyAllBtn = page.getByTestId("open-in-kiro-copy");
    await copyAllBtn.click();
    await expect(copyAllBtn).toHaveAttribute("data-copy-status", "copied");
    await expect(copyAllBtn).toHaveText("Copied");

    // 3. Pact collapse & #new-task-id focus via /api/debug/sim (isolated unpublished run)
    const inviteCode = `e2e-ux-${Date.now()}`;
    const inviteRes = await page.request.post("/api/debug/sim", {
      headers: { "x-admin-token": "e2e-admin-token" },
      data: {
        action: "create_invite",
        code: inviteCode,
        allowedRunCount: 2,
        caps: { maxMinutes: 30, maxParallel: 2, maxToolCalls: 80 },
      },
    });
    expect(inviteRes.ok()).toBe(true);

    await page.route("**/api/run-autopsy", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          owner: "octocat",
          repo: "hello-world",
          fullName: "octocat/hello-world",
          sha: "deadbeef1234567890abcdef1234567890abcdef",
          defaultBranch: "main",
          status: "dead",
          deadReasons: ["deprecated_dependencies"],
          cause: "Legacy Node package uses deprecated dependencies.",
          lastWords: "Freeze legacy build",
          lifespanYears: 4,
          yearsDead: 3,
          stars: 128,
          forks: 19,
          languages: ["JavaScript"],
          asOf: "2026-11-17T00:00:00.000Z",
          chips: [],
          signalChips: { M1: [], M2: [], M3: [], M4: [], M5: [], M6: [] },
        }),
      });
    });

    await page.goto("/");
    await page.getByTestId("repo-url-input").fill("https://github.com/octocat/hello-world");
    await page.getByTestId("invite-code-input").fill(inviteCode);
    await page.getByTestId("submit-start-run").click();

    await expect(page).toHaveURL(/\/tomb\/octocat\/hello-world\?run=run-/);
    const runId = new URL(page.url()).searchParams.get("run") ?? "";
    expect(runId).toMatch(/^run-/);

    await stepSimRun(page.request, runId, "exhume");
    await stepSimRun(page.request, runId, "certificate");
    await stepSimRun(page.request, runId, "plan");
    await stepSimRun(page.request, runId, "pact");

    await page.getByTestId("ask-pact-button").click();
    await expect(page).toHaveURL(new RegExp(`/runs/${runId}/pact$`));
    await expect(page.getByTestId("pact-editor")).toBeVisible();

    const addTaskBtn = page.getByTestId("pact-btn-add-task-open");
    const newTaskForm = page.getByTestId("pact-new-task-form");
    await expect(addTaskBtn).toHaveAttribute("aria-expanded", "false");
    await expect(newTaskForm).toHaveAttribute("data-open", "false");
    await expect(newTaskForm).toHaveAttribute("aria-hidden", "true");

    await addTaskBtn.click();
    await expect(addTaskBtn).toHaveAttribute("aria-expanded", "true");
    await expect(newTaskForm).toHaveAttribute("data-open", "true");
    await expect(newTaskForm).toHaveAttribute("aria-hidden", "false");
    await expect(page.locator("#new-task-id")).toBeFocused();

    await addTaskBtn.click();
    await expect(addTaskBtn).toHaveAttribute("aria-expanded", "false");
    await expect(newTaskForm).toHaveAttribute("data-open", "false");
    await expect(newTaskForm).toHaveAttribute("aria-hidden", "true");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("Reduced-motion toggle sets html attribute and keeps modal, replay, gate, and history controls working before reset", async ({
    page,
  }) => {
    const { pageErrors, consoleErrors } = attachErrorListeners(page);

    await page.goto("/replay/live-gulp-plumber-t40");
    await expect(page.getByTestId("replay-event-66")).toBeVisible();

    const reducedMotionBtn = page.getByTestId("a11y-reduced-motion-toggle");
    await expect(reducedMotionBtn).toHaveAttribute("aria-pressed", "false");
    await reducedMotionBtn.click();

    await expect(reducedMotionBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("html")).toHaveAttribute("data-ui-reduced-motion", "true");
    await expect(page.getByTestId("replay-player")).toHaveAttribute("data-reduced-motion", "true");
    await expect(page.getByTestId("replay-stage")).toHaveAttribute("data-reduced-motion", "true");

    // Replay jump + pin + Escape under reduced motion
    const event10 = page.getByTestId("replay-event-10");
    await event10.getByTestId("event-summary").click();
    await expect(event10).toHaveAttribute("data-cursor", "true");
    await expect(page.getByTestId("replay-event-count")).toContainText("10 / 66");

    const necromancerRow = page.getByTestId("roster-row-necromancer");
    await necromancerRow.click();
    await expect(necromancerRow).toHaveAttribute("data-pinned", "true");
    await expect(necromancerRow).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(necromancerRow).toHaveAttribute("data-pinned", "false");
    await expect(necromancerRow).toHaveAttribute("aria-pressed", "false");

    // Reliquary modal open + Escape close under reduced motion
    await page.getByTestId("replay-jump-end").click();
    await page.getByTestId("replay-reliquary-link").click();
    await expect(page).toHaveURL(/\/runs\/live-gulp-plumber-t40\/relic$/);
    await expect(page.locator("html")).toHaveAttribute("data-ui-reduced-motion", "true");

    const viewOutputBtn = page.getByTestId("view-output-install-before");
    await viewOutputBtn.click();
    const modal = page.getByTestId("output-modal");
    await expect(modal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(viewOutputBtn).toBeFocused();

    // History search & clear under reduced motion
    await page.locator('[data-nav-link="history"]').click();
    await expect(page).toHaveURL(/\/history$/);
    await expect(page.locator("html")).toHaveAttribute("data-ui-reduced-motion", "true");
    const searchInput = page.getByRole("searchbox", { name: "Filter recorded history" });
    await searchInput.fill("gulp-plumber");
    await page.getByTestId("history-clear-search").click();
    await expect(searchInput).toHaveValue("");

    // Gate suggestion fill under reduced motion
    await page.locator('[data-nav-stage="gate"]').click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator("html")).toHaveAttribute("data-ui-reduced-motion", "true");
    await page.getByTestId("gate-suggestion-floatdrop/gulp-plumber").click();
    await expect(page.getByTestId("repo-url-input")).toHaveValue(
      "https://github.com/floatdrop/gulp-plumber"
    );
    await expect(page.getByTestId("submit-diagnose-autopsy")).toBeFocused();

    // Reset reduced-motion toggle cleanly
    await reducedMotionBtn.click();
    await expect(reducedMotionBtn).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("html")).not.toHaveAttribute("data-ui-reduced-motion", "true");

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});

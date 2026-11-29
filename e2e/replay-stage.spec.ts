import { expect, test } from "@playwright/test";

test.describe("Replay stage (T40 recorded run)", () => {
  test("shows the crypt map and channels, and shares one cursor with the event log", async ({ page }) => {
    await page.goto("/replay/live-gulp-plumber-t40");
    const stage = page.getByTestId("replay-stage-panel");
    await expect(stage).toBeVisible();
    await expect(stage.getByText("T1", { exact: true }).first()).toBeVisible();
    await expect(stage.getByText("Merged", { exact: true }).first()).toBeVisible();
    await expect(stage.getByTestId("replay-timeline")).toContainText("66 of 66");

    // The legacy reset control and the stage timeline drive the same cursor.
    await page.getByTestId("replay-reset").click();
    await expect(stage.getByTestId("replay-timeline")).toContainText("0 of 66");
    await expect(page.getByTestId("replay-event-1")).toHaveCount(0);

    await stage.getByTestId("timeline-next").click();
    await expect(stage.getByTestId("replay-timeline")).toContainText("1 of 66");
    await expect(page.getByTestId("replay-event-1")).toBeVisible();
  });

  test("Legion shows the live stage", async ({ page }) => {
    await page.goto("/runs/live-gulp-plumber-t40/legion");
    await expect(page.getByTestId("legion-stage")).toBeVisible();
    await expect(page.getByTestId("legion-stage").getByTestId("replay-timeline")).toBeVisible();
  });
});

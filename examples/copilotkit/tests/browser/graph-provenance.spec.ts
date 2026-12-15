import { expect, test } from "@playwright/test";

test("subject events, event sources and unavailable edge sources use real browser APIs", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto("/");
  await page.getByLabel("存取金鑰").fill("owner-secret");
  await page.getByRole("button", { name: "登入", exact: true }).click();
  await page.getByRole("button", { name: "Graph Memory", exact: true }).click();

  const timeline = page.getByRole("region", { name: "Fact timeline", exact: true });
  const detail = page.getByRole("region", { name: "Memory detail", exact: true });
  await expect(timeline).toContainText("FeatureHub 目前部署 v2");
  await timeline.getByRole("button", { name: /deployed_version/ }).first().click();

  const edgeDetail = detail.getByRole("article", { name: "Fact Edge Detail" });
  // Expand Raw Data, Evidence & Sources to access Sources panel
  await edgeDetail.getByRole("region", { name: "Raw Data" }).locator("summary").click();
  const sources = edgeDetail.getByRole("region", { name: "Memory sources", exact: true }).first();
  await expect(sources).toContainText("Thread state");
  await expect(sources).toContainText("Runs: state");
  await expect(sources).toContainText("來源對話不可用");
  await expect(sources.getByRole("button", { name: "Open Session" })).toHaveCount(0);

  const events = edgeDetail.getByRole("region", { name: "Related Events", exact: true }).first();
  await events.locator("details > summary").first().click();
  await expect(events.getByRole("region", { name: "Memory sources", exact: true })).toContainText("Thread state");
  await expect(events).toContainText("FeatureHub → v2");

  // Navigate to FeatureHub Subject Detail and verify its Related Events
  await page.getByRole("list", { name: "Wiki pages", exact: true }).getByRole("button", { name: /FeatureHub/ }).click();
  await detail.getByRole("region", { name: "Wiki Subjects", exact: true }).getByRole("button", { name: "FeatureHub · system", exact: true }).click();
  const subjectDetail = detail.getByRole("article", { name: "Subject Detail" });
  await expect(subjectDetail.getByRole("region", { name: "Related Events", exact: true })).toContainText("11/05");
  expect(errors).toEqual([]);
});

test("Open Session selects the source thread and loads history; deleted history stays unavailable", async ({ page }) => {
  // UI contract: real Graph responses; availability/mapping and Host history use explicit fixtures.
  await page.route("**/api/graph/a/sources?**", async route => {
    const response = await route.fetch();
    const value = await response.json();
    for (const source of value.sources) {
      if (!("kind" in source.provenance)) {
        source.availability = "available";
        source.openThreadId = "browser-source-thread";
      }
    }
    await route.fulfill({ response, json: value });
  });
  let deleted = false;
  const loaded: string[] = [];
  await page.route("**/api/threads/a/browser-source-thread/history", async route => {
    loaded.push(route.request().url());
    await route.fulfill(
      deleted
        ? { status: 404, json: { error: "Deleted" } }
        : { json: { runs: [{ input: { id: "source-user", role: "user", content: "Original source conversation" }, status: "completed", events: [] }] } },
    );
  });
  await page.goto("/");
  await page.getByLabel("存取金鑰").fill("owner-secret");
  await page.getByRole("button", { name: "登入", exact: true }).click();
  await page.getByRole("button", { name: "Graph Memory", exact: true }).click();

  const timeline = page.getByRole("region", { name: "Fact timeline", exact: true });
  const detail = page.getByRole("region", { name: "Memory detail", exact: true });
  await timeline.getByRole("button", { name: /deployed_version/ }).first().click();
  await detail.getByRole("region", { name: "Raw Data" }).locator("summary").click();
  await detail.getByRole("button", { name: "Open Session", exact: true }).first().click();
  await expect(page.getByText("Original source conversation", { exact: true })).toBeVisible();
  expect(loaded.length).toBeGreaterThanOrEqual(2);

  await page.getByRole("button", { name: "Graph Memory", exact: true }).click();
  await timeline.getByRole("button", { name: /deployed_version/ }).first().click();
  await detail.getByRole("region", { name: "Raw Data" }).locator("summary").click();
  deleted = true;
  await detail.getByRole("button", { name: "Open Session", exact: true }).first().click();
  await expect(detail.getByRole("alert")).toContainText("原始對話已刪除或無權存取");
  await expect(page.getByRole("button", { name: "Graph Memory", exact: true })).toHaveAttribute("aria-current", "page");
});

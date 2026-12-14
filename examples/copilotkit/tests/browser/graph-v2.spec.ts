import { expect, test } from "@playwright/test";

test("real V2 API renders shared Wiki subjects, event evidence, current/history states, and event focus", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("response", r => {
    if (r.url().includes("/api/graph/") && r.status() >= 400) errors.push(`Graph API ${r.status()}`);
  });
  await page.goto("/");
  await page.getByLabel("存取金鑰").fill("owner-secret");
  await page.getByRole("button", { name: "登入", exact: true }).click();
  await page.getByRole("button", { name: "Graph Memory", exact: true }).click();

  const timeline = page.getByRole("region", { name: "Fact timeline", exact: true });
  const detail = page.getByRole("region", { name: "Memory detail", exact: true });
  await expect(timeline).toContainText("FeatureHub 目前部署 v2");
  await expect(timeline.locator("ol > li").filter({ hasText: "deployed_version" })).toHaveCount(1);
  await timeline.getByLabel("時間檢視").selectOption("history");
  await expect(timeline).toContainText("FeatureHub 目前部署 v1");
  await expect(timeline).toContainText("FeatureHub 目前部署 v2");

  // Click a Fact Edge in the list -> unified Fact Edge Detail
  await timeline.getByRole("button", { name: /rolled_back/ }).first().click();
  await expect(detail.getByRole("article", { name: "Fact Edge Detail" })).toContainText("隔天 Bob 把 FeatureHub 回滾到舊版");

  // Click a Wiki in the list -> Wiki Detail with Subjects -> Subject Detail
  const pages = page.getByRole("list", { name: "Wiki pages", exact: true });
  await pages.getByRole("button", { name: /FeatureHub/ }).click();
  const subjects = detail.getByRole("region", { name: "Wiki Subjects", exact: true });
  await expect(subjects).toContainText("FeatureHub 的快取");
  await subjects.getByRole("button", { name: "FeatureHub 的快取 · component", exact: true }).click();
  await expect(detail.getByRole("article", { name: "Subject Detail" })).toContainText("parentSubjectId");

  // Enter Event Focus Mode from Subject's Related Events and return to global graph
  const relatedEvents = detail.getByRole("region", { name: "Related Events", exact: true });
  await relatedEvents.getByRole("button", { name: "Show in graph" }).first().click();
  const graphRegion = page.getByRole("region", { name: "Knowledge graph", exact: true });
  await expect(graphRegion).toHaveAttribute("data-mode", "event-focus");
  await expect(graphRegion).toContainText("Subject nodes");
  await graphRegion.getByRole("button", { name: "Back to global graph", exact: true }).click();
  await expect(graphRegion).not.toHaveAttribute("data-mode", "event-focus");
  await expect(page.locator(".memory-graph .memory-graph-node")).toHaveCount(8);

  await page.screenshot({ path: "../../artifacts/graph-memory-v2-part-2/browser.png", fullPage: true });
  expect(errors).toEqual([]);
});

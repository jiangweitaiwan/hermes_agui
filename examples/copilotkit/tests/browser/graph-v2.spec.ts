import { expect, test } from "@playwright/test";

test("real V2 API renders shared Wiki subjects, event evidence, current/history states, and three-layer focus graph", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("response", r => {
    if (r.url().includes("/api/graph/") && r.status() >= 400) errors.push(`Graph API ${r.status()}`);
  });
  await page.goto("/");
  await page.getByLabel("存取金鑰").fill("owner-secret");
  await page.getByRole("button", { name: "登入", exact: true }).click();
  await page.getByRole("button", { name: "Graph Memory", exact: true }).click();

  const l1Graph = page.getByRole("region", { name: "Knowledge graph", exact: true });
  const timeline = page.getByRole("region", { name: "Fact timeline", exact: true });
  const detail = page.getByRole("region", { name: "Memory detail", exact: true });
  const focusGraph = page.getByRole("region", { name: "Focus graph", exact: true });

  await expect(timeline).toContainText("FeatureHub 目前部署 v2");
  await expect(timeline.locator("ol > li").filter({ hasText: "deployed_version" })).toHaveCount(1);
  await timeline.getByLabel("時間檢視").selectOption("history");
  await expect(timeline).toContainText("FeatureHub 目前部署 v1");
  await expect(timeline).toContainText("FeatureHub 目前部署 v2");

  // Click a Fact Edge in the list -> unified Fact Edge Detail in L2
  await timeline.getByRole("button", { name: /rolled_back/ }).first().click();
  await expect(detail.getByRole("article", { name: "Fact Edge Detail" })).toContainText("隔天 Bob 把 FeatureHub 回滾到舊版");

  // Click a Wiki in the list -> Wiki Detail in L2 + Wiki Focus in L3 -> Subject Detail (L3 preserved)
  const pages = page.getByRole("list", { name: "Wiki pages", exact: true });
  await pages.getByRole("button", { name: /FeatureHub/ }).click();
  await expect(focusGraph).toHaveAttribute("data-focus-kind", "wiki");
  const subjects = detail.getByRole("region", { name: "Wiki Subjects", exact: true });
  await expect(subjects).toContainText("FeatureHub 的快取");
  await subjects.getByRole("button", { name: "FeatureHub 的快取 · component", exact: true }).click();
  const subjectDetail = detail.getByRole("article", { name: "Subject Detail" });
  await expect(subjectDetail).toContainText("FeatureHub 的快取");
  // Technical metadata like parentSubjectId lives in collapsed Raw Data panel
  await subjectDetail.getByRole("region", { name: "Raw Data" }).locator("summary").click();
  await expect(subjectDetail).toContainText("parentSubjectId");
  // L3 still preserves Wiki Focus
  await expect(focusGraph).toHaveAttribute("data-focus-kind", "wiki");

  // Enter Event Focus Mode in L3 from Subject's Related Events; L1 stays mounted and untouched
  const relatedEvents = detail.getByRole("region", { name: "Related Events", exact: true });
  await relatedEvents.getByRole("button", { name: "Show in graph" }).first().click();
  await expect(focusGraph).toHaveAttribute("data-focus-kind", "event");
  await expect(focusGraph).toContainText("Subject nodes");
  await expect(l1Graph.locator(".memory-graph .memory-graph-node")).toHaveCount(8);

  // Back to previous focus restores Wiki Focus in L3
  await focusGraph.getByRole("button", { name: "Back to previous focus", exact: true }).click();
  await expect(focusGraph).toHaveAttribute("data-focus-kind", "wiki");
  await expect(l1Graph.locator(".memory-graph .memory-graph-node")).toHaveCount(8);

  expect(errors).toEqual([]);
});

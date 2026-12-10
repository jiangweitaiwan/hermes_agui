import { test, expect } from "@playwright/test";
const bot = { id: "assistant", name: "Assistant", status: "active", description: "", harness: "hermes", templateId: "native",
  ownerId: "owner", projectId: "workspace", skills: [], toolsets: [], delegationTargets: [], model: "test", provider: "custom", createdAt: "", updatedAt: "" };
const templates = [{ id: "native", name: "Native", harness: "hermes", model: "test", provider: "custom", skills: [], toolsets: [] }];
const entry = "/tests/fixtures/bot-management-browser.html";
test("pending management discovery never claims static mode", async ({ page }) => {
  await page.route("**/api/bots", route => route.fulfill({ json: [bot] }));
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/bots/options", async route => { await ready; await route.fulfill({ json: templates }); });
  await page.goto(entry);
  await expect(page.getByRole("status")).toHaveText("正在載入 Bot 管理設定…");
  await expect(page.getByText("Static mode：", { exact: false })).toHaveCount(0);
  release();
  await page.getByRole("button", { name: "新增 Bot", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "建立 Bot" })).toBeVisible();
});
test("failed management discovery reports failure and recovers on retry", async ({ page }) => {
  await page.route("**/api/bots", route => route.fulfill({ json: [bot] }));
  let attempts = 0;
  await page.route("**/api/bots/options", route => ++attempts === 1
    ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.fulfill({ json: templates }));
  await page.goto(entry);
  await expect(page.getByRole("alert")).toContainText("HTTP 503");
  await expect(page.getByText("Static mode：", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "新增 Bot", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "重試載入" }).click();
  await expect(page.getByRole("button", { name: "新增 Bot", exact: true })).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});
test("only the static Bot list contract enables static mode", async ({ page }) => {
  await page.route("**/api/bots", route => route.fulfill({ json: ["assistant"] }));
  await page.route("**/api/bots/options", route => route.fulfill({ contentType: "text/html", body: "<html>SPA fallback</html>" }));
  await page.goto(entry);
  await expect(page.getByText("Static mode：", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "新增 Bot", exact: true })).toHaveCount(0);
});
test("an HTML options response cannot disable managed mode silently", async ({ page }) => {
  await page.route("**/api/bots", route => route.fulfill({ json: [] }));
  await page.route("**/api/bots/options", route => route.fulfill({ contentType: "text/html", body: "<html>SPA fallback</html>" }));
  await page.goto(entry);
  await expect(page.getByRole("alert")).toContainText("管理選項");
  await expect(page.getByText("Static mode：", { exact: false })).toHaveCount(0);
});

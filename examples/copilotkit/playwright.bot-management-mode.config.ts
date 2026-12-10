import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: "tests/browser", testMatch: "bot-management-mode.spec.ts", workers: 1, retries: 0,
  timeout: 15000, expect: { timeout: 2500 },
  use: { baseURL: "http://127.0.0.1:3046", headless: true,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } },
  webServer: { command: "node_modules/.bin/vite . --host 127.0.0.1 --port 3046",
    url: "http://127.0.0.1:3046/tests/fixtures/bot-management-browser.html", timeout: 30000 } });

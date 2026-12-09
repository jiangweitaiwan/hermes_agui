import { defineConfig } from "@playwright/test";
export default defineConfig({testDir:"tests/browser",testMatch:"llm-openrouter.spec.ts",workers:1,retries:0,
  use:{baseURL:"http://127.0.0.1:3043",headless:true,launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}},
  webServer:{command:"node_modules/.bin/vite . --host 127.0.0.1 --port 3043",url:"http://127.0.0.1:3043/tests/fixtures/llm-control-browser.html",timeout:30000}});

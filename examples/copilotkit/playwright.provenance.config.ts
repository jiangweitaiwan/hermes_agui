import {defineConfig} from "@playwright/test";
export default defineConfig({
 testDir:"tests/browser",testMatch:"graph-provenance.spec.ts",outputDir:process.env.PLAYWRIGHT_TEST_OUTPUT_DIR??"test-results/graph-provenance",
 workers:1,retries:0,timeout:60000,expect:{timeout:15000},
 use:{baseURL:"http://127.0.0.1:3039",headless:true,
  launchOptions:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{}},
 webServer:{command:"node --import tsx tests/fixtures/graph-v2-browser-server.ts",url:"http://127.0.0.1:3039",reuseExistingServer:false,timeout:60000},
});

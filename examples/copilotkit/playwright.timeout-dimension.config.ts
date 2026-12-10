import {defineConfig} from '@playwright/test';
export default defineConfig({testDir:'tests/browser',testMatch:'timeout-dimension.spec.ts',use:{baseURL:'http://127.0.0.1:3043',headless:true,launchOptions:{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}},webServer:{command:'node --import tsx tests/fixtures/timeout-dimension-server.ts',port:3043}});

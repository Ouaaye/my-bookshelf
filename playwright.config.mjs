import { defineConfig } from '@playwright/test';

// 端到端测试（真浏览器 + 真后端 + 沙箱账本）。
// 端口 8752 是契约写死的，不换端口：跑测试前必须没有别的实例在占。
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 40_000,
  expect: { timeout: 6_000 },
  fullyParallel: false,
  workers: 1,            // 共用一个后端与一份账本，串行才可复现
  retries: 0,            // 不要用重试掩盖不稳定，抖了就查明原因
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  outputDir: 'test-results',

  use: {
    baseURL: 'http://127.0.0.1:8752',
    channel: 'chrome',   // 用系统 Chrome，不下载 Playwright 自带浏览器
    headless: true,
    viewport: { width: 1440, height: 900 },
    actionTimeout: 8_000,
    navigationTimeout: 15_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off'
  },

  webServer: {
    command: 'node src/server/index.js --root tests/fixtures/book --reader-root tests/fixtures/reader --data-dir .sandbox/e2e --partner-root tests/fixtures/partner',
    url: 'http://127.0.0.1:8752/api/health',
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
    // 模型地址指向死端口：查重走 sha 层就够，别让 embedding 拖住测试
    env: { OLLAMA_BASE_URL: 'http://127.0.0.1:9' }
  }
});

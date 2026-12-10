import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: 'productCoverage.spec.ts',
  workers: 1,
  timeout: 30000,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:5187', ...devices['Desktop Chrome'] },
  webServer: {
    command: 'npm run dev --workspace frontend -- --host 127.0.0.1 --port 5187 --strictPort',
    cwd: '..',
    url: 'http://127.0.0.1:5187/tests/productCoverage.html',
    reuseExistingServer: false,
    timeout: 60000,
  },
});

import { defineConfig } from '@playwright/test';

// Used by CI `npx playwright merge-reports --config merge-reports.config.ts <blob-dir>`.
export default defineConfig({
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report/merged/report', open: 'never' }],
    ['json', { outputFile: 'playwright-report/merged/results.json' }],
  ],
});

import { defineConfig, devices } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { loadConfig } from './utils/config';
import { logInfo, logWarn } from './utils/logger';

const projectRoot = path.resolve(__dirname, '..');
const caPathFromEnv = process.env.OPENPROJECT_CA_CERT_PATH || process.env.NODE_EXTRA_CA_CERTS;
const defaultCaPath = path.resolve(projectRoot, 'opnc-root-ca.crt');

if (!process.env.NODE_EXTRA_CA_CERTS) {
  const candidate = caPathFromEnv ?? defaultCaPath;
  if (fs.existsSync(candidate)) {
    process.env.NODE_EXTRA_CA_CERTS = candidate;
    logInfo('[Playwright Config] Using CA certificate:', candidate);
  } else if (caPathFromEnv) {
    logWarn('[Playwright Config] CA certificate not found at', candidate, '- TLS verification may fail.');
  }
}

const config = loadConfig();
const baseURL = process.env.OPENPROJECT_URL || `https://${config.openproject.host}`;

const workersFromEnv = process.env.E2E_WORKERS
  ? parseInt(process.env.E2E_WORKERS, 10)
  : 1;

function runTimestamp(): string {
  const d = new Date();
  const Y = d.getFullYear();
  const M = String(d.getMonth() + 1).padStart(2, '0');
  const D = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${Y}-${M}-${D}_${h}-${m}-${s}`;
}

// Report and run artifacts in timestamped folder outside test-results (Playwright disallows HTML report inside test-results)
const runDir = `playwright-report/run-${runTimestamp()}`;
// Multi-preview CI shards set E2E_BLOB_REPORT=1; merge-reports builds the combined HTML.
const blobReport = process.env.E2E_BLOB_REPORT === '1';

export default defineConfig({
  testDir: './tests',
  forbidOnly: !!process.env.CI,
  workers: Number.isNaN(workersFromEnv) ? 1 : workersFromEnv,
  // CI: one retry classifies intermittent PullPreview flakes without doubling wall time.
  retries: process.env.CI ? 1 : 0,
  globalSetup: require.resolve('./global-setup'),
  reporter: blobReport
    ? [
        ['list'],
        ['blob', { outputDir: 'blob-report' }],
        ['json', { outputFile: `${runDir}/results.json` }],
        ['junit', { outputFile: `${runDir}/junit.xml` }],
      ]
    : [
        ['list'],
        ['html', { outputFolder: `${runDir}/report`, open: 'never' }],
        ['json', { outputFile: `${runDir}/results.json` }],
        ['junit', { outputFile: `${runDir}/junit.xml` }],
      ],
  use: {
    baseURL: baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: {
      // Retain video only for failed tests (HTML report). Squash never uploads webm.
      // Set E2E_VIDEO=off to disable globally. MCP project forces video off below.
      mode: process.env.E2E_VIDEO === 'off' ? 'off' : 'retain-on-failure',
      size: { width: 1280, height: 800 },
    },
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    headless: true,
    actionTimeout: 30000,
    navigationTimeout: 30000,
  },
  projects: [
    {
      name: 'auth-setup',
      use: { ...devices['Desktop Chrome'], screen: undefined },
      fullyParallel: false,
      workers: 1,
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: 'keycloak-tests',
      // Playwright 1.64 forwards device `screen`; keep pre-1.64 window.screen / media-query behavior.
      use: { ...devices['Desktop Chrome'], screen: undefined },
      fullyParallel: false,
      workers: 1,
      testMatch: '**/kc-integration.spec.ts',
    },
    {
      name: 'nextcloud-tests',
      use: { ...devices['Desktop Chrome'], screen: undefined },
      fullyParallel: false,
      workers: 1,
      testMatch: '**/nc-integration.spec.ts',
    },
    {
      name: 'op-integration-tests',
      dependencies: ['auth-setup'],
      use: { ...devices['Desktop Chrome'], screen: undefined },
      // Inherit top-level workers (E2E_WORKERS; default 1 local, CI sets 2).
      fullyParallel: true,
      testMatch: '**/*.spec.ts',
      testIgnore: [
        '**/kc-integration.spec.ts',
        '**/nc-integration.spec.ts',
        '**/mcp/**/*.spec.ts',
        '**/auth.setup.ts',
        // Runs once after this project via op-teardown-tests (storage must survive the suite).
        '**/05-teardown-and-disconnect/04-delete-storage.spec.ts',
      ],
    },
    {
      name: 'op-teardown-tests',
      dependencies: ['op-integration-tests'],
      use: { ...devices['Desktop Chrome'], screen: undefined },
      fullyParallel: false,
      workers: 1,
      testMatch: '**/05-teardown-and-disconnect/04-delete-storage.spec.ts',
    },
    {
      name: 'mcp-tests',
      use: {
        ...devices['Desktop Chrome'],
        screen: undefined,
        // API/protocol checks — no useful UI to record.
        video: 'off',
      },
      fullyParallel: false,
      workers: 1,
      testMatch: '**/mcp/**/*.spec.ts',
    },
  ],
});


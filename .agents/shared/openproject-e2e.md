---
name: tests
description: E2E test conventions for OpenProject integration tests. Use when writing, modifying, or reviewing Playwright tests, page objects, utilities, or locators in this repository.
---

# OpenProject E2E Tests Skill

Canonical source for:

- `.cursor/rules/openproject-e2e.mdc`
- `.agents/skills/tests/SKILL.md`
- `.claude/skills/tests/SKILL.md`
- root `AGENTS.md` E2E summary

## Architecture Overview

The Playwright project lives under `e2e/` in this repository. Paths below are **relative to `e2e/`**.

- `tests/`: Playwright spec files (integration flows across OpenProject, Nextcloud, Keycloak).
- `pageobjects/`: Page Object Model classes wrapping UI interactions.
- `locators/`: JSON locator definitions for each product (`openproject.json`, `nextcloud.json`, `keycloak.json`).
- `utils/`: Shared helpers (config, env/hosts, API clients, error handling, logging, version detection, test helpers).
- `global-setup.ts`: Pre-test setup (Kubernetes setup-job wait, version detection, env var enrichment).
- `playwright.config.ts`: Playwright runner config (headless by default, workers, retries, etc.). `retries: 1` when `CI` is set (else `0`) — one CI retry classifies PullPreview intermittents; prefer condition waits (AMPF folder visibility, file-picker row poll after WebDAV seed) over more retries.
- Spec order: Playwright still schedules specs alphabetically by path, so numeric filename prefixes (as in `00-installation-and-upgrade/` and `02-project-storages/`) decide what starts first — e.g. marketplace install → latest app must start after tests that need the older helm-pinned version. With `E2E_WORKERS>1` neighbouring specs overlap, so a prefix alone does not protect shared state; add a lock (see Parallel workers, locks and sharding).

Page object inheritance:
- `BasePage` → domain base pages (`OpenProjectBasePage`, `NextcloudBasePage`, `KeycloakBasePage`) → concrete pages (Login, Home, Admin, etc.).

## Locator Rules

- Never put selectors directly into test code; always use locator rules and JSON files in `locators/`.
- Locator file structure:

```json
{
  "url": "https://example/",
  "selectors": {
    "loginButton": { "by": "getByRole", "value": { "role": "button", "name": "Login" } }
  }
}
```

- Prefer semantic locators: `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder`, `getByTitle`.
- Use `getByTestId` when `data-testid` attributes are available.
- Use `locator` (CSS/XPath) only as a last resort when semantic selectors are not possible.
- Keep locator keys descriptive and stable (e.g., `usernameInput`, `projectSettingsButton`, `storageCreationSuccessMessage`).
- See `utils/locators_guide.md` for detailed locator patterns and supported `by` values.

## Page Object Conventions

- When adding a new test, first check if an existing page object can be reused or extended before creating a new one.
- Do not put UI flows (navigations, clicks, form fills) in `utils/test-helpers.ts`; move them into page objects.
- All page objects must:
  - Extend the appropriate domain base page (`OpenProjectBasePage`, `NextcloudBasePage`, `KeycloakBasePage`) or `BasePage`.
  - Load locators via the base constructor using the correct locator JSON file.
  - Use `getLocator(key)` to resolve selectors; do not hardcode selectors inside page objects.
- Domain base pages:
  - `OpenProjectBasePage` uses `locators/openproject.json`.
  - `NextcloudBasePage` uses `locators/nextcloud.json`.
  - `KeycloakBasePage` uses `locators/keycloak.json`.
- Export page objects via `index.ts` barrel files per domain for consistent imports.
- Encapsulate complex flows in page methods rather than duplicating sequences in tests.

### Waiting

- Never use `page.waitForTimeout` / fixed sleeps in tests, page objects, or utils.
- Wait for a condition instead, in this preference order:
  1. `locator.waitFor` / `expect(locator).toBeVisible|Hidden|Enabled`
  2. `page.waitForURL` (often `Promise.all` with the click that navigates)
  3. `page.waitForResponse` / `waitForRequest` for known XHR
  4. `expect.poll(...)` / `expect(...).toPass(...)` for multi-signal or soft UI polls
- Prefer existing API pollers (`waitForNextcloudStorageHealthy`, `waitForAmpfFolderVisibleToUser`, etc.) over UI sleep loops when the durable signal is server-side.
- Do not replace sleeps with `waitForLoadState('networkidle')` as a default.

## Error Handling Standards

- Always use typed catches:

```ts
try {
  // ...
} catch (error: unknown) {
  logError("Something failed", getErrorMessage(error));
}
```

- Never use `catch (error: any)` or untyped `catch (error)` in new or modified code.
- Use `getErrorMessage(error)` from `utils/error-utils.ts` to safely extract an error message from unknown values.
- Avoid truly silent failures:
  - For expected fallbacks, at least log with `logDebug` or `logWarn`.
  - For unexpected failures, use `logError` and either rethrow or fail fast depending on context.

## Logging Standards

- Use the central logger from `utils/logger.ts`:
  - `logDebug(...)`
  - `logInfo(...)`
  - `logWarn(...)`
  - `logError(...)`
- Do not use `console.log`, `console.warn`, or `console.error` directly in tests, page objects, or utils.
- Log level is controlled by `E2E_LOG_LEVEL` (`debug`, `info`, `warn`, `error`) and defaults to `info`.
  - Use `logDebug` for verbose troubleshooting.
  - Use `logInfo` for high-level lifecycle information (start/end of major flows).
  - Use `logWarn` for recoverable issues and fallbacks.
  - Use `logError` for failures that should normally fail the run or require attention.

## Environment and Configuration

- Always resolve environment name and hosts via `utils/env-hosts.ts`:
  - `resolveEnvName()` chooses the environment (`local`, `edge`, `stage`, etc.) based on `E2E_ENV` or `ENV` (default: `local`).
  - `resolveHosts(envName?)` returns OpenProject, Nextcloud, and Keycloak hosts using env vars with per-env defaults.
- Do not duplicate host or environment resolution logic inside tests or helpers; always call the shared utilities.
- **Credentials:** use `utils/test-users.ts` and `utils/mcp-token.ts` (never hardcode logins in specs). Local defaults: admin password `admin`, Keycloak users alice/brian/storageadmin `1234` (oauth users such as Oliver/Bob keep their own defaults in `test-users.ts`). Bob_AI MCP token comes from `opnc-secrets` (`run-tests.sh` reads it into `MCP_OAUTH_TOKEN`). On `E2E_ENV=pullpreview`, those modules **fail closed** without secret-backed `E2E_ADMIN_PASS` / `E2E_USER_PASS` / `MCP_OAUTH_TOKEN` (or per-role `E2E_*_PASS`). Do not invent local defaults for PullPreview. GitHub secret mapping: `pullpreview/docs/README.md#secrets-required-for-every-preview-deploy`.
- Configuration is loaded once in `utils/config.ts` and exposed as `testConfig`:
  - Service URLs and versions.
  - Setup method and environment name.
  - Any additional test-level configuration.
- **Setup method (`testConfig.setupMethod`)** — used to mutually gate auth-mode suites:
  - Resolution order: `SETUP_METHOD` env → `--setupMethod` CLI → `environments/override.yaml` → `test-results/e2e-env.json` → default `oauth2` (same as `environments/default/config.yaml`). Override beats a stale e2e-env from a prior run.
  - Helm `integration.setupMethod` in override configures the **cluster**; Playwright must resolve the same value (via env or override.yaml) or tests skip incorrectly.
  - `@oauth2` specs use `oauth2Tags` + `skipUnlessSetupMethod('oauth2')` — run only on oauth2 stacks.
  - `@sso-external` specs use `ssoExternalTags` + `skipUnlessSetupMethod('sso-external')` — run only on Keycloak SSO stacks.
  - Dual-mode specs use `dualSetupTags` + `skipUnlessSetupMethod('sso-external', 'oauth2')` and switch Alice SSO vs Oliver local auth inside the same Squash case (`loginOpenProjectAsIntegrationUser` / `prepareIntegrationUserForDemoStorage` in `tests/opncintegration/shared.ts`). Do not duplicate TCs per setup method.
  - Import `dualSetupTags` / `oauth2Tags` / `ssoExternalTags` / `skipUnlessSetupMethod` / `isSetupMethod` from `tests/base-test` — not from `shared.ts`.
  - Guard `beforeAll` / `afterAll` with `isSetupMethod(...)` so skipped suites do not run API cleanup hooks.
  - Pure Keycloak-only or Oliver-connect/disconnect-only flows stay single-mode (`oauth2Tags` or `ssoExternalTags`). Shared product flows (enable/marketplace/upgrade, project storages, file linking, NC admin/personal settings, header link, unified search, dashboard widget, Text/Talk smart picker) are dual-mode.
  - Match Playwright to the **currently deployed** stack (`environments/override.yaml` / `SETUP_METHOD`). Do not redeploy just to flip auth mode when the suite under test is dual-mode.
  - Local example: with no `SETUP_METHOD` and no `setupMethod` in override (or `setupMethod: 'oauth2'`), `E2E_ENV=local ./run-tests.sh --no-open-report --project=op-integration-tests` runs `@oauth2` and skips `@sso-external`. For Keycloak SSO stacks set `setupMethod: 'sso-external'` in override (or `SETUP_METHOD=sso-external`).
  - **Never change Helm/chart/setup to green a failing E2E** (charts, helmfile, default environments, setup scripts). Do not re-introduce NC admin-group grants or similar privilege escalations to hide AMPF/storage failures (NEX-738). Fix or quarantine the product/test; see `AGENTS.md` Editing Standards.
  - **Keycloak token exchange:** `integration.sso.tokenExchange` defaults to `true` (manual/local stacks come up fully configured). E2E deploys run without it (customer-minimal, OP login token): CI E2E workflows pass `SSO_TOKEN_EXCHANGE=false`; for local sso-external E2E set `integration.sso.tokenExchange: false` in `environments/override.yaml` before `make deploy`.
  - **AMPF:** `integration.setupProjectFolder` (default `true`). AMPF-specific specs call `skipUnlessAmpf()`; `waitForNextcloudStorageHealthy` requires the product-registered `projectFolder` on AMPF stacks.
  - **Red results:** a failure that matches a known product bug (e.g. NEX-738 `insufficient_privileges` / "No Nextcloud connection", NEX-739 "Authentication with Nextcloud failed") is a valid signal. Do not add soft reloads, warning-as-pass, or test-side ACL/IdP fixes to hide it.
- `global-setup.ts`:
  - Optionally waits for Kubernetes `setup-job` completion when `SETUP_JOB_CHECK=true` (uses `utils/pod-waiter.ts`).
  - Runs `detectAllVersions()` from `utils/version-detect.ts` to populate version-related env vars (OpenProject, Nextcloud, Keycloak, etc.) if not already set.
  - Persists resolved `SETUP_METHOD` into `test-results/e2e-env.json` for workers.
  - On `sso-external`, verifies (read-only) that the Keycloak `nextcloud` client has direct access grants + the nextcloud audience mapper for WebDAV ROPC; `keycloak.sh` provisions both. Failure hard-fails global setup. Tests never mutate Helm or Keycloak client config to get green. SSO storage-admin login may create the dedicated `storageadmin` realm user at test time.
- **Browser session reuse (`storageState`):**
  - Project `auth-setup` (`tests/auth.setup.ts`) runs before `op-integration-tests`, wipes `e2e/.auth/`, and writes persona files (`storage-admin`, `integration`, `secondary`, `nc-admin`). That directory is gitignored — never commit it. On SSO it resets Alice to non-admin. `storage-admin` is the local OpenProject admin on oauth2, and a dedicated Keycloak user (`storageadmin`) elevated to OP admin on sso-external. Alice is never elevated.
  - No project-level `use.storageState`. Shared helpers in `tests/opncintegration/shared.ts` (`loginOpenProjectAs*`, `loginNextcloudAs*`) restore cookies via `ensureWithRecovery` in `utils/auth-session.ts`, then navigate. On miss they UI-login once, rewrite the persona file, and continue. Pass `{ cold: true }` (or call page-object login directly) for specs that assert login UX (e.g. `sso-logins`, OAuth connect/disconnect/revoke).
  - Prefer those helpers over `clearCookies()` + full login for role hops. Do **not** `savePersona` from a context that just logged out or revoked tokens; call `invalidatePersona(name)` if a shared file may be poisoned.
  - Per-worker personas: `auth-setup` writes base files to `e2e/.auth/*.json`; each worker copies them on first use into `e2e/.auth/w{parallelIndex}/` and only rewrites its own copy (`utils/auth-session.ts`), so workers never clobber each other's storageState. For manual chaos: delete or empty a file under `e2e/.auth/w0/` mid-suite; the next helper restore must re-login.

## Type Safety

- Prefer explicit TypeScript interfaces and types for:
  - API responses (e.g., OpenProject v3, Nextcloud capabilities and status endpoints, Keycloak server info).
  - Config structures and helper return types.
- Avoid `Record<string, any>` and other untyped shapes in new or refactored code.
- Keep interfaces close to their usage (e.g., in `utils/version-detect.ts` for version APIs).

## Test Helpers and Reuse

- Use functions for repetitive actions so they can be reused later rather than copied into each spec.
- **`utils/test-helpers.ts`** must contain only API-specific helpers and orchestration that combines API checks with page objects for UI fallback:
  - API helpers: `ensureProjectExists`, `getProjectStorages`, `ensureProjectHasNoNextcloudStorage`.
  - Orchestration: `ensureProjectHasNextcloudStorage` (API checks + optional UI via `OpenProjectProjectStoragesPage`).
- **`utils/openproject-api.ts`** for direct API interactions with OpenProject (projects, users, storages).
- Storage bootstrap for dual-mode specs: `prepareIntegrationUserForDemoStorage` / product AMPF sync waiters in `tests/opncintegration/shared.ts` (not removed ACL/admin helpers).
- **UI flows** belong in page objects, not test-helpers:
  - `OpenProjectHomePage.copyDemoProjectViaUi(newIdentifier)` – copy demo project via UI.
  - `OpenProjectProjectStoragesPage.navigateTo(identifier)`, `addNextcloudStorage()`, `hasNextcloudStorage()` – project storages UI.
- When adding new cross-test flows:
  - Prefer page objects for UI flows; use test-helpers only for API or orchestration.
- After UI actions that should succeed, verify the expected durable UI state (not only transient flash copy):
  - Example: after adding Nextcloud storage from OpenProject, wait for the create POST / return to the storages list and assert `nextcloudStorageRow`. Prefer Banner-scoped locators (e.g. `.Banner-title`) if asserting flash text — bare `getByText('Successful creation.')` matches both the Banner and `#polite` and trips Playwright strict mode.

## OpenProject/Nextcloud Integration Notes

- SSO-created users may not exist in OpenProject until they complete a browser login. Alice stays non-admin. Admin-only UI uses `loginOpenProjectAsStorageAdmin`: local OP admin on oauth2, Keycloak `storageadmin` on sso-external. Local admin on SSO is not an OIDC user, so instance Add projects asks for Nextcloud grant and OpenProject 500s. API helpers still authenticate as the local OP admin.
- OpenProject may store the SSO user login as an email (e.g. `alice@example.com`) even when Keycloak login uses the short username (`alice`). `findUserByIdentifier` / membership helpers in `utils/openproject-api.ts` match short usernames to email logins (`brian` → `brian@example.com`); keep using short usernames from `TestUser` at call sites.
- **OAuth2 (`SETUP_METHOD=oauth2`)**: use `OLIVER_OAUTH_USER` with `ensureOpenProjectLocalUser` / `ensureNextcloudLocalUser` (not Keycloak). Personal-settings connect/disconnect uses `NextcloudPersonalSettingsPage` plus `OpenProjectLoginPage.loginIfPrompted` / `authorizeOAuthApplicationIfPrompted`. Authorize polling must stop once the browser is already on Nextcloud (prior grant / auto-redirect). When expecting a disconnected UI, prefer a short `isConnected(500)` probe over the default multi-second negative wait; skip wizard re-dismiss on Connect if login already dismissed it (`clickConnectToOpenProject(0)`).
- OpenProject onboarding EnjoyHint can reappear after navigating away from home and block project-storage UI clicks. `ensureProjectHasNextcloudStorage` dismisses the tutorial after navigate; do not assume home `waitForReady()` is enough for later pages.
- OpenProject file links and Nextcloud WebDAV files have separate cleanup paths. Deleting `OpenProject/<project folder>/<file>` from Nextcloud does not remove `/api/v3/file_links` records from the work package. Repeatable upload/link tests should delete stale OpenProject file links by work package and file name before uploading, and clean them again in `afterAll`. WebDAV deletes can return HTTP 423; `deleteNextcloudFile` retries — still treat leftover 423s as cleanup noise, not product failures, when the assertion already passed.
- Files-tab hover actions can be icon-only. In OpenProject 17.3, the linked-file actions observed are: download via `/download`, open location with accessible name `"Open file in location"`, and unlink with accessible name `"Remove file link"`. Prefer locator keys/page-object helpers for these actions and avoid clicking destructive actions in availability-only tests.

### Dual-mode prepare and Nextcloud UI

Prefer `integrationBrowserUser()` + `prepareIntegrationUserForDemoStorage(page)` from `tests/opncintegration/shared.ts` for dual-mode membership, Demo storage, and NC↔OP connection:

- Default prepare leaves **no** OpenProject browser session (oauth2). Pass `{ openProjectSession: true }` only when the spec’s next step needs Oliver already logged into OpenProject. Specs that only need Nextcloud should omit it and login with `NextcloudLoginPage` (+ optional `redirectPath`).
- Storage link and Oliver NC↔OP connect are API-first: skip admin UI when Demo project storage is already linked; `isNextcloudUserConnectedToOpenProject` (OCS) short-circuits personal-settings Connect when already connected.
- Use `NextcloudLoginPage.login(..., { redirectPath })` when the first useful screen is not the dashboard (e.g. `/index.php/apps/files/files`, `/index.php/settings/user/openproject`) to avoid a dashboard settle hop. On `sso-external`, non-admin users (Alice/Brian) authenticate via Keycloak OIDC inside `login` / `loginIfPrompted` — do not fill the local NC password form for them. NC admin keeps local password login on both modes.
- Reuse/extend existing NC page objects before adding new ones: `NextcloudPersonalSettingsPage`, `NextcloudDashboardPage`, `NextcloudAdminSettingsPage`, `NextcloudHeaderPage`, `NextcloudFilesPage`, `NextcloudTextPage`, `NextcloudTalkPage`. Locators stay in `locators/nextcloud.json`.
- Smart picker (TC-2248) needs Nextcloud **Text** (`text`) and **Talk** (`spreed`) in `nextcloud.enableApps` (local: `environments/override.yaml`). After changing `enableApps`, `make deploy` updates the configmap; if apps are missing, install/enable with `occ` or restart the Nextcloud pod so `beforestart.sh` applies them. Map Squash steps to Text; Talk may be a post-step smoke check without changing `stepCount`.
- Text editor: scope to the document viewer (`#viewer` / `textEditorContent`) — folder description ProseMirror must not receive slash-menu input. Prefer page-object helpers (`openMarkdownFile`, slash trigger, `closeViewer`) over raw editor clicks.
- Create-WP modal: fill vue-select type/status/project via `fillVueSelectOption` (wait for options, assert `.vs__selected`); set subject last. NcTextField may leave Vue `subject` empty under Playwright — `createWorkPackageFromModal` may patch an empty subject on the create POST; keep that until upstream binds reliably.
- Unified search: `NextcloudHeaderPage.searchUnified` retries fill until the openproject-search request fires (avoid a single fill that races the search input).
- After `make teardown-all` + fresh `make setup` / `make deploy`, re-trust the cluster CA on macOS before browser runs (export `opnc-ca-secret` and `security add-trusted-cert` — see root README / local deploy notes).
- Optional dwell capture: `E2E_PAGE_TIMING=1` writes `e2e/playwright-report/page-timing.jsonl`; summarize with `node e2e/scripts/analyze-page-timing.mjs`.
## Squash TM Reporting

- Squash TM result import maps Playwright results through the test's automated test reference, and this repository stores that mapping in Playwright annotations.
- When a Playwright test corresponds to a Squash TM test case, add `squashTestCase(...)` from `utils/squash-metadata.ts` to the test declaration. The first argument is the numeric Squash test case ID.
- Use `squashTestCase(2148, { tag: ['@smoke'] })` when a mapped test also needs Playwright tags. Playwright accepts one details object per test, so do not add a second custom metadata object.
- The publisher derives the automated reference from the Playwright report as `integration-qa-helmfile/<spec folder>#<spec file>#<test title>` (folder and file are separated by `#`, not `/`). Set the **same** value in Squash TM → Automation → Automated test reference. Example: `integration-qa-helmfile/e2e/tests/opncintegration#op-integration.spec.ts#Access OpenProject via Keycloak user authentication`.
- Official format reference: [Squash TM Playwright automation](https://tm-en.doc.squashtest.com/latest/user-guide/manage-automated-tests/techno/playwright.html).
- Squash test case, campaign, and iteration IDs are numeric Squash API IDs. Do not invent these IDs from date/time, `@smoke`, `@regression`, GitHub run ID, or other labels; use those values in generated names/descriptions instead.
- If a Squash-mapped test is renamed or moved, update the Squash TM automated test reference to match the new generated reference (including the exact Playwright test title).
- CI publishing uses `npm run squash:publish` after Playwright has produced `playwright-report/run-*/results.json`. Publishing needs `SQUASH_TM_API_TOKEN` and either `SQUASH_TM_ITERATION_ID` or a future campaign-based iteration creation flow.

### Aligning Squash cases with Playwright

- Prefer aligning Squash **Action** text to what the automation actually does (and keep chronological UI order). Do not force Playwright to follow legacy/scrambled Squash steps that invent flows the product or helpers do not perform.
- Squash **prerequisites** (login, admin elevation, membership, healthy storage, cleanup) may stay out of Squash steps. In Playwright, run that work as **setup before** the first `test.step()`, not as counted steps.
- `test.step('...')` titles should match Squash Action text as closely as practical; Squash step import matches **by position**, so count and order must still match exactly.
- For multi-screen UI wizards (e.g. add Nextcloud project storage), prefer **granular page-object methods** (one method per Squash step) over one opaque helper called from a single step. Shared helpers like `ensureProjectHasNextcloudStorage` may remain for non-Squash setup in other tests.
- For idempotent re-runs (resource already present), keep the same `test.step()` count: skip create actions when already configured, assert the expected end state, and still verify the final Squash expected result.

### Per-test step results (Playwright `test.step()`)

Squash TM import supports `tests[].test_steps[]` with per-step status and attachments. The API matches steps **by position**: the number of imported steps must equal the number of manual steps on the Squash test case (see [import from pipelines](https://tm-en.doc.squashtest.com/latest/user-guide/manage-automated-tests/devops/importResultsFromPipeline.html)).

- Enable in CI with `SQUASH_TM_IMPORT_STEPS=true` (set in `.github/workflows/e2e.yml`).
- Use **top-level** `test.step('...', async () => { ... })` only; do not rely on nested steps for Squash alignment.
- Pass `stepCount: N` in `squashTestCase(...)` where `N` is the Squash manual step count. The publisher validates Playwright step count against this annotation and, when `SQUASH_TM_VALIDATE_STEP_COUNT=true`, against Squash TM via API.
- On mismatch, the publisher logs a warning and omits `test_steps` for that test (unless `SQUASH_TM_STRICT_STEP_COUNT=true`).
- When step import is enabled, suite-level `junit.xml` is not attached (per-test results and step attachments are used instead). `github-run.txt` remains at suite level.
- Squash manual steps must be defined in the same order as Playwright `test.step()` blocks.

Example (login is a Squash step):

```ts
import { squashTestCase } from '../../utils/squash-metadata';

test(
  'OpenProject Files tab lists linked Nextcloud items and available actions',
  squashTestCase(2148, { stepCount: 4 }),
  async ({ page }) => {
    await test.step('Login to OpenProject as the test user', async () => {
      // ...
    });
    await test.step('Open the target work package', async () => {
      // ...
    });
    await test.step('Open the Files tab', async () => {
      // ...
    });
    await test.step('Hover over a linked file', async () => {
      // ...
    });
  }
);
```

Example (login/admin are Squash prerequisites, not steps):

```ts
test(
  'Add Nextcloud file storage to Demo project',
  squashTestCase(2064, { stepCount: 6 }),
  async ({ page }) => {
    // Setup matching Squash prerequisites (not counted as steps).
    await loginViaKeycloak(page);
    await ensureAdminForSession(page);

    await test.step('Open the project external file storages settings', async () => {
      // ...
    });
    await test.step('Click on New storage (+Storage)', async () => {
      // ...
    });
    // ... remaining Squash Actions as top-level test.step() blocks
  }
);
```

## Running Tests

### Agents (required)

AI coding agents **must** execute and re-run Playwright verification through Docker so the host does not need `e2e/node_modules` or Playwright browsers:

```bash
cd e2e
# Local Helm / k3d (*.test → host via docker-compose extra_hosts)
E2E_ENV=local ./run-tests.sh --no-open-report --project=op-integration-tests tests/path/to.spec.ts

# PullPreview (hosts + secret-backed passwords; no local admin/user password fallback)
E2E_ENV=pullpreview \
  OPENPROJECT_HOST=….my.opf.run NEXTCLOUD_HOST=nextcloud.….my.opf.run KEYCLOAK_HOST=keycloak.….my.opf.run \
  E2E_ADMIN_PASS=… E2E_USER_PASS=… MCP_OAUTH_TOKEN=… \
  ./run-tests.sh --no-open-report --project=op-integration-tests tests/path/to.spec.ts
```

- After `package-lock.json` / `Dockerfile` changes: add `--build`.
- Do **not** install Playwright browsers or run host `npx playwright test` for verification.
- Interactive locator discovery (playwright-cli / Playwright MCP) may still target a live UI; landing code and Docker verification still follow this guide.
- PullPreview credentials come from deploy secrets (`PULLPREVIEW_*` → `E2E_*` / `MCP_OAUTH_TOKEN`); see Environment and Configuration above and `pullpreview/docs/README.md#secrets-required-for-every-preview-deploy`.

### General

- Tests run in headless mode by default (see `playwright.config.ts`).
- Workers: see Parallel workers, locks and sharding below.
- Retries: `CI` → 1 attempt after failure (reported as flaky if then pass); local → 0. Do not raise retries to hide AMPF/WebDAV/picker lag — wait for the condition instead.
- AMPF sync completion: prefer `Storages::AutomaticallyManagedStorageSyncJob.perform_now` via kubectl (`runAutomaticallyManagedStorageSync`). UI **Sync now** only queues `perform_later`; `clickSyncNow` waits for enqueue + Healthy (Last sync is minute-precision). Then wait on `waitForAmpfFolderVisibleToUser` / `waitForAmpfFolderHiddenFromUser` — product sync only; never grant/deny Groupfolders ACL or MKCOL the AMPF folder from tests (that hid NEX-738-class bugs). Docker E2E has no kubectl — UI path only. Full-stack NC `beforestart` always waits on Keycloak; do not set `keycloak.enabled: false` with Nextcloud.
- AMPF member addition / removal (TC-2262, TC-2270): OpenProject learns the Nextcloud user id only when that user opens the Files tab and the storage token is fetched. After membership is in place, log in as the secondary user and call `ensureFilesTabNextcloudConnected`. Do not call `ensureAmpfStorageSynced` in these specs — member add/remove and the first storage connection already queue the sync, and a forced sync would hide a broken trigger. Wait until the folder is hidden before adding the member. `waitForAmpfFolderHiddenFromUser` treats only HTTP 404/403 as hidden.
- AMPF permission-boundary (TC-2266): prefer kubectl `revokeAmpfAccessByStrippingFilePermissions` (returns true when it ran). On false (CI/Docker), `ensureE2ENoFilesProjectRole` + `ensureUserIsProjectMember(..., 'E2E No Files')` + `ensureAmpfStorageSynced` — do not `test.skip` for missing kubectl. Admin Roles UI create uses href `/admin/roles/new` + permission `value=` checkboxes; skip public perms (e.g. `view_project`) — they are not rendered.
- OAuth credentials reset (TC-2257): `05-teardown-and-disconnect/039-*` — after Files-tab suites, **before** TC-2260 delete-storage (CI `nc-oauth` recreate clears user tokens). Prefer kubectl `getNextcloudStorageOauthClientCredentials`. On CI/Docker: isolated NC context → `recreateNextcloudOpenProjectOauthClientCredentials` → Admin Replace (the UI step is the only path that applies secrets to OP; no API pre-sync) — do not `test.skip` for missing kubectl.
- OAuth access-token expire / silent refresh (TC-2258): prefer local kubectl `expireOpenProjectStorageAccessTokens` (Docker mounts host kubeconfig via `run-tests.sh`). On PullPreview CI, `e2e.yml` mints ephemeral SSH certs from `HETZNER_CA_KEY` and sets `E2E_CLUSTER_SSH_*` so Playwright SSHs to the preview and runs the same rails expire — do not silent-skip on `CI=true` when cluster exec is missing.
- Video recording: **on by default** for UI projects (`playwright.config.ts` `use.video.mode`). Disable with `E2E_VIDEO=off`. Videos land under `e2e/test-results/`.
- Match Playwright to the deployed auth mode (`SETUP_METHOD` or `environments/override.yaml`):
  - OAuth2 stack: `@oauth2` runs; `@sso-external` skips. Grep: `--grep @oauth2`.
  - SSO-external stack: `@sso-external` runs; `@oauth2` skips. Grep: `--grep @sso-external`.
  - CI scheduled/manual OP-NC runs always pass `--grep @${SETUP_METHOD}` so opposite-mode
    specs are not collected. Squash publish also omits skips whose reason matches
    `Requires SETUP_METHOD` (safety net for ungated local full-suite runs).
- **Docker (only supported local path):**
  - Run all tests: `./run-tests.sh` (default `E2E_ENV=local`) or `npm run test:docker`
  - Target env: `E2E_ENV=edge|stage|pullpreview ./run-tests.sh`
  - Pass Playwright args: `./run-tests.sh --grep @smoke`; force rebuild: `./run-tests.sh --build`
  - Agents: always pass `--no-open-report`
  - Reports and traces are bind-mounted to `playwright-report/` and `test-results/` on the host

### Parallel workers, locks and sharding

All specs share one live stack (one OpenProject, one Nextcloud, one Demo project), so parallel safety comes from locks and unique test data, not from separate environments.

- Workers: `op-integration-tests` is `fullyParallel: true` and uses `E2E_WORKERS` (default 1 locally; CI `e2e.yml` / `e2e-deploy-test.yml` set 2). Try locally with `E2E_WORKERS=2 ./run-tests.sh …` (passed through `docker-compose.yml`). `auth-setup`, `op-teardown-tests`, `keycloak-tests`, `nextcloud-tests` and `mcp-tests` stay `workers: 1`. Raising CI above 2 is untested on PullPreview.
- Locks: set on the describe with `test.describe.configure({ lock: '<name>' })`. Tests that share a lock name never overlap; `-exclusive-` runs with no other test in flight.

  | Lock | Use for | Current specs |
  |---|---|---|
  | `-exclusive-` | Anything that breaks the whole stack for other tests | app enable / upgrade / marketplace, OAuth credentials reset (TC-2257), delete-storage |
  | `oliver-oauth` | Oliver's single OP↔NC OAuth connection | oauth2 connect, token refresh / revocation, disconnect |
  | `ampf-membership` | Demo project membership and roles that drive AMPF ACLs | AMPF member addition / removal, permission boundary |
  | `nc-personal-settings` | Global NC personal OpenProject toggles | NC personal settings, NC unified search |

- New specs: if a test changes state other tests read (app version, OAuth clients, storage, Oliver tokens, Demo membership, NC personal prefs), reuse the matching lock; use `-exclusive-` only when no narrower lock fits, because it serialises the whole run. Do not rely on alphabetical order between specs in the same lock — each spec sets up and restores its own preconditions.
- Data isolation: specs that upload or link files create their own work package and unique NC paths/names (e.g. `testInfo.testId` or a timestamp suffix) and clean up both OpenProject file links and WebDAV files. Do not reuse Demo WP #2 or fixed file names in new specs. Project-copy setup uses a unique project identifier.
- Teardown: `05-teardown-and-disconnect/04-delete-storage.spec.ts` is excluded from `op-integration-tests` and runs once afterwards in `op-teardown-tests` (`dependencies: ['op-integration-tests']`), because storage must survive the whole suite. Put any new run-once-at-end spec there, not in the main project.
- Sharding (CI only): manual `e2e.yml` has `shard_count` `1` (default) or `2` (MCP forced to 1). Each shard deploys its own PullPreview (`…-sN` label) and runs `--shard=k/n` with `E2E_BLOB_REPORT=1`; the `merge_reports` job builds one HTML report via `e2e/merge-reports.config.ts`, and the `e2e_result` gate fails if any shard failed. Squash publishes per shard; the test plan syncs only from shard 1. Never run two shards against one live preview — the lock map only works within one Playwright run. Raise to 2 only when one preview at `E2E_WORKERS=2` (~18m oauth2) is too slow; it doubles Hetzner usage and Let's Encrypt `opf.run` pressure. Do not dispatch another PullPreview run (e.g. the other setup method) at the same time without quota headroom. Scheduled runs and `e2e-deploy-test.yml` do not shard. XWiki / GitLab suites map to separate jobs (like SSO ∥ OAuth2), not shards.

## Optional: Playwright CLI

For when to use CLI vs Playwright MCP while authoring tests, see [`.agents/shared/playwright-test-authoring.md`](playwright-test-authoring.md).

The `playwright-cli` tool is for **interactive** exploration against a live site: snapshots, optional tracing or video outside Docker `./run-tests.sh` verification, and discovering selector strategies. Output lines that look like Playwright API calls are **hints** for locator design, not something to paste into this repo’s specs.

- **Install / run:** use `playwright-cli` if installed globally; otherwise `npx playwright-cli` (see `.agents/shared/playwright-cli/SKILL.md` under "Local installation").
- **Useful commands (subset):** `open`, `goto`, `snapshot`, `click`, `fill`, `close`; `tracing-start` / `tracing-stop`; `video-start` / `video-stop`; named sessions `-s=name`, `list`, `close-all`.
- **Full command reference:** `.agents/shared/playwright-cli/SKILL.md` and `.agents/shared/playwright-cli/references/`.

**This repository:** do not put raw selectors or CLI-generated `page.*` lines into `tests/`. Add stable keys to `locators/*.json`, use `getLocator` in page objects, and call page object methods from specs (see Locator Rules and Page Object Conventions above).

## Writing Style

- Keep all documentation, comments, and README files short and precise.
- No emojis, no decorative characters, no redundant explanations.
- Only comment non-obvious logic; do not narrate what the code does.

## Self-Improvement Directive

- After significant refactoring or architectural changes, update this `SKILL.md` to reflect new conventions.
- Keep this file concise and focused on project-specific knowledge.

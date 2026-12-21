---
name: tests
description: E2E test conventions for OpenProject integration tests. Use when writing, modifying, or reviewing Playwright tests, page objects, utilities, or locators in this repository.
paths:
  - "e2e/tests/**/*.ts"
  - "e2e/pageobjects/**/*.ts"
  - "e2e/utils/**/*.ts"
  - "e2e/locators/**/*.json"
  - "e2e/playwright.config.ts"
  - "e2e/global-setup.ts"
---

# OpenProject E2E Tests Skill

Canonical source: `.agents/shared/openproject-e2e.md`.

When this skill triggers, read `.agents/shared/openproject-e2e.md` before writing or reviewing E2E tests. This adapter stays at `.agents/skills/tests/SKILL.md` so Codex and Cursor can auto-discover it.

Bootstrap rules:

- The Playwright project lives under `e2e/`.
- **Run / re-run tests only via Docker:** from `e2e/`, `./run-tests.sh --no-open-report …` (local stack or PullPreview env vars). Do not `npm install`, `playwright install`, or `npx playwright test` on the host when verifying changes. PullPreview also needs secret-backed `E2E_ADMIN_PASS` / `E2E_USER_PASS` / `MCP_OAUTH_TOKEN` (fail-closed; see openproject-e2e.md).
- Keep selectors in `locators/*.json`, not in spec files.
- Put UI flows in page objects and API/data orchestration in `utils/`.
- For Squash TM-mapped tests, use `squashTestCase(...)` from `utils/squash-metadata.ts`; follow the canonical guide for reference format (`folder#file#title`), numeric Squash IDs, prerequisites-vs-steps, and `test.step()` alignment.
- Use `logDebug` / `logInfo` / `logWarn` / `logError`, typed catches, and `getErrorMessage`.
- Never use `waitForTimeout`; wait on URL/locator/response/`expect.poll` (see openproject-e2e.md Waiting).
- For OpenProject/Nextcloud integration details, especially SSO user provisioning, oauth2 vs sso-external gating (`SETUP_METHOD` / override.yaml), and file-link cleanup, follow the canonical guide.
- Specs run in parallel on one shared stack (CI `E2E_WORKERS=2`): a spec that changes shared state needs a Playwright lock, file/link specs use their own work package and unique names, and run-once-at-end specs go in `op-teardown-tests`; see openproject-e2e.md Parallel workers, locks and sharding.
- Never change Helm/chart/setup configuration to make a failing E2E pass; see `AGENTS.md` Editing Standards and openproject-e2e.md Environment.

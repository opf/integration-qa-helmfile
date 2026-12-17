---
name: tests
description: E2E test conventions for OpenProject integration tests. Use when writing, modifying, or reviewing Playwright tests, page objects, utilities, or locators in this repository.
---

# OpenProject E2E Tests Skill

Canonical source: `.agents/shared/openproject-e2e.md`.

When this skill triggers, read `.agents/shared/openproject-e2e.md` before writing or reviewing E2E tests. This adapter stays at `.claude/skills/tests/SKILL.md` so Claude can auto-discover it.

Bootstrap rules:

- The Playwright project lives under `e2e/`.
- Keep selectors in `locators/*.json`, not in spec files.
- Put UI flows in page objects and API/data orchestration in `utils/`.
- For Squash TM-mapped tests, use `squashTestCase(...)` from `utils/squash-metadata.ts`; follow the canonical guide for reference format (`folder#file#title`), numeric Squash IDs, prerequisites-vs-steps, and `test.step()` alignment.
- Use `logDebug` / `logInfo` / `logWarn` / `logError`, typed catches, and `getErrorMessage`.
- Never use `waitForTimeout`; wait on URL/locator/response/`expect.poll` (see openproject-e2e.md Waiting).
- For OpenProject/Nextcloud integration details, especially SSO user provisioning, oauth2 vs sso-external gating (`SETUP_METHOD` / override.yaml), and file-link cleanup, follow the canonical guide.
- Never change Helm/chart/setup configuration to make a failing E2E pass; see `AGENTS.md` Editing Standards and openproject-e2e.md Environment.

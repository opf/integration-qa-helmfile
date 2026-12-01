/**
 * Warm base e2e/.auth/*.json once per run for op-integration-tests.
 * Workers copy into e2e/.auth/w{N}/ on first use; missing/stale files re-login.
 */
import { test as setup, expect } from '@playwright/test';
import {
  clearAuthDir,
  personaFileExists,
  restorePersona,
  savePersona,
} from '../utils/auth-session';
import { NC_ADMIN_USER } from '../utils/test-users';
import { getErrorMessage } from '../utils/error-utils';
import { logInfo, logWarn } from '../utils/logger';
import { NextcloudLoginPage } from '../pageobjects/nextcloud';
import {
  captureAliceAdminStatus,
  ensureSecondaryIntegrationUserProvisioned,
  integrationBrowserUser,
  isOauth2Setup,
  loginNextcloudAsAdmin,
  loginOpenProjectAsIntegrationUser,
  loginOpenProjectAsSecondaryUser,
  loginOpenProjectAsStorageAdmin,
  restoreAliceAdminStatus,
  secondaryIntegrationUser,
} from './opncintegration/shared';

setup.describe.configure({ mode: 'serial' });
setup.setTimeout(300_000);

setup.beforeAll(() => {
  clearAuthDir();
});

setup.afterAll(async () => {
  if (!isOauth2Setup()) {
    await restoreAliceAdminStatus();
  }
});

setup('storage-admin persona', async ({ page }) => {
  if (!isOauth2Setup()) {
    try {
      await captureAliceAdminStatus();
    } catch (error: unknown) {
      logWarn('[auth.setup] captureAliceAdminStatus: %s', getErrorMessage(error));
    }
  }
  await loginOpenProjectAsStorageAdmin(page, { cold: true });
  await savePersona(page.context(), 'storage-admin', 'base');
  expect(personaFileExists('storage-admin', 'base')).toBe(true);
});

setup('integration persona (OP + NC)', async ({ page }) => {
  // SSO: Alice already warmed as storage-admin — reuse OP/KC cookies, then add NC.
  // Avoid a second cold OP login here (Keycloak/OP load hangs under serial setup pressure).
  if (!isOauth2Setup() && personaFileExists('storage-admin', 'base')) {
    const restored = await restorePersona(page.context(), 'storage-admin', 'base');
    if (!restored) {
      await loginOpenProjectAsIntegrationUser(page, { cold: true });
    }
  } else {
    await loginOpenProjectAsIntegrationUser(page, { cold: true });
  }
  // Do not clearCookies here — keep OP + KC cookies in the same storageState.
  const user = integrationBrowserUser();
  const ncLogin = new NextcloudLoginPage(page);
  await ncLogin.login(user.username, user.password, {
    redirectPath: '/index.php/apps/files/files',
  });
  await savePersona(page.context(), 'integration', 'base');
  expect(personaFileExists('integration', 'base')).toBe(true);
});

setup('secondary persona (OP + NC)', async ({ page }) => {
  await ensureSecondaryIntegrationUserProvisioned(page);
  if (!personaFileExists('secondary', 'base')) {
    // oauth2 provision is API-only — warm OP+NC in one context (do not cold-clear between).
    await loginOpenProjectAsSecondaryUser(page, { cold: true });
    const user = secondaryIntegrationUser();
    const ncLogin = new NextcloudLoginPage(page);
    await ncLogin.login(user.username, user.password, {
      redirectPath: '/index.php/apps/files/files',
    });
    await savePersona(page.context(), 'secondary', 'base');
  }
  expect(personaFileExists('secondary', 'base')).toBe(true);
});

setup('nc-admin persona', async ({ page }) => {
  await loginNextcloudAsAdmin(page, {
    cold: true,
    redirectPath: '/index.php/apps/files/files',
  });
  await savePersona(page.context(), 'nc-admin', 'base');
  expect(personaFileExists('nc-admin', 'base')).toBe(true);
  // Worker-scoped path must copy-on-first-use from base (TA-74).
  expect(personaFileExists('nc-admin')).toBe(true);
  logInfo('[auth.setup] nc-admin warmed as %s', NC_ADMIN_USER.username);
});

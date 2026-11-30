import type { Page } from '@playwright/test';
import { test, expect, oauth2Tags, skipUnlessSetupMethod } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import { OpenProjectAdminStoragesPage, OpenProjectHomePage } from '../../../pageobjects/openproject';
import { replaceNextcloudStorageOauthClientCredentials } from '../../../utils/openproject-api';
import {
  getNextcloudStorageOauthClientCredentials,
  isKubectlAvailable,
  recreateNextcloudOpenProjectOauthClientCredentials,
  type StorageOauthClientCredentials,
} from '../../../utils/openproject-oauth-tokens';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logError, logWarn } from '../../../utils/logger';
import { loginNextcloudAsAdmin, loginOpenProjectAsStorageAdmin } from '../shared';

// Lives under 05-teardown as 99-* so it runs last: CI recreates the NC OAuth client
// (no kubectl to read OP oauth_clients), which clears user tokens and must not run
// before Files-tab / linking suites.
test.describe('OAuth2 Storage Client Credentials Reset', oauth2Tags, () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(() => {
    skipUnlessSetupMethod('oauth2');
  });

  test(
    'Reset or Replace OAuth Storage Client Credentials in Admin',
    squashTestCase(2257, { stepCount: 3 }),
    async ({ page }) => {
      const adminStorages = new OpenProjectAdminStoragesPage(page);
      let homePage: OpenProjectHomePage;

      logInfo('TC-2257', 'Setup: admin session');
      try {
        homePage = await loginOpenProjectAsStorageAdmin(page);
      } catch (error: unknown) {
        logError('TC-2257', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step(
        'Navigate to OpenProject Administration -> File storages -> edit Nextcloud storage',
        async () => {
          logInfo('TC-2257', 'Step 1: Opening Nextcloud storage admin edit');
          await homePage.navigateToAdminStoragesSettings();
          await homePage.waitForAdminStoragesSettingsUrl(30_000);
          await adminStorages.openNextcloudStorage();
          await expect(adminStorages.getLocator('replaceNextcloudOAuthButton').first()).toBeAttached({
            timeout: 15000,
          });
        },
      );

      await test.step(
        'Re-enter/update the OAuth client ID and client secret, then save',
        async () => {
          logInfo('TC-2257', 'Step 2: Loading credentials and replacing via Admin UI');
          // Recreate only after the storages page is open. Apply to OP via API immediately
          // so a UI flake cannot leave storage OAuth broken for later steps.
          const credentials = await loadStorageOauthCredentials(page);
          await adminStorages.reenterNextcloudOAuthCredentials(
            credentials.clientId,
            credentials.clientSecret,
          );
        },
      );

      await test.step(
        'Verify storage configuration saves successfully and health check confirms valid connection',
        async () => {
          logInfo('TC-2257', 'Step 3: Running health checks after credentials save');
          await adminStorages.expectHealthyStatusPill();
          await adminStorages.runHealthChecksNow();
          await adminStorages.expectNoUnhealthyNotifications();
          await expect(adminStorages.getLocator('storageHealthUnhealthyPill').first()).toHaveCount(0);
        },
      );
    },
  );
});

/**
 * kubectl/rails when available (re-enter same secret). Else NC nc-oauth recreate + OP API
 * sync before returning (CI/Docker). Uses an isolated browser context so NC admin login
 * cannot disturb the OP admin page.
 */
async function loadStorageOauthCredentials(page: Page): Promise<StorageOauthClientCredentials> {
  if (await isKubectlAvailable()) {
    try {
      return await getNextcloudStorageOauthClientCredentials();
    } catch (error: unknown) {
      logWarn(
        'TC-2257 rails credential load failed; falling back to NC nc-oauth: %s',
        getErrorMessage(error),
      );
    }
  } else {
    logInfo('TC-2257', 'kubectl unavailable — recreating NC OAuth client via nc-oauth');
  }

  const browser = page.context().browser();
  if (!browser) {
    throw new Error('TC-2257: browser unavailable for isolated NC admin context');
  }
  const ncContext = await browser.newContext();
  try {
    const ncPage = await ncContext.newPage();
    await loginNextcloudAsAdmin(ncPage, {
      redirectPath: '/index.php/settings/admin/openproject',
      cold: true,
    });
    const credentials = await recreateNextcloudOpenProjectOauthClientCredentials(ncPage);
    await replaceNextcloudStorageOauthClientCredentials(
      credentials.clientId,
      credentials.clientSecret,
    );
    return credentials;
  } finally {
    await ncContext.close();
  }
}

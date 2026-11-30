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

// Numbered 08 (not 05) so alphabetic suite order runs after token refresh/revocation:
// Replace Nextcloud OAuth clears user OAuthClientTokens and would poison 06/07 if run first.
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
          // Load/recreate only here — nc-oauth deletes the old NC client; apply to OP via API
          // immediately so a later UI flake cannot leave the stack with broken OAuth.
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
 * sync before returning (CI/Docker).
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

  const ncPage = await page.context().newPage();
  try {
    await loginNextcloudAsAdmin(ncPage, {
      redirectPath: '/index.php/settings/admin/openproject',
    });
    const credentials = await recreateNextcloudOpenProjectOauthClientCredentials(ncPage);
    await replaceNextcloudStorageOauthClientCredentials(
      credentials.clientId,
      credentials.clientSecret,
    );
    return credentials;
  } finally {
    await ncPage.close();
  }
}

import { test, expect, oauth2Tags, skipUnlessSetupMethod, skipUnlessAmpf } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  NextcloudLoginPage,
  NextcloudPersonalSettingsPage,
  NextcloudFilesPage,
} from '../../../pageobjects/nextcloud';
import { OLIVER_OAUTH_USER } from '../../../utils/test-users';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logError } from '../../../utils/logger';
import { ampfProjectFolder, prepareIntegrationUserForDemoStorage } from '../shared';

test.describe('Teardown & Disconnect - OAuth2 Account Disconnection', oauth2Tags, () => {
  test.describe.configure({ timeout: 300_000, lock: 'oliver-oauth' });
  test.beforeEach(() => {
    skipUnlessSetupMethod('oauth2');
    skipUnlessAmpf();
  });

  test(
    '[oauth2] Disconnect Nextcloud Account from Nextcloud User Settings',
    squashTestCase(2162, { stepCount: 4 }),
    async ({ page }) => {
      const ncLoginPage = new NextcloudLoginPage(page);
      const personalSettingsPage = new NextcloudPersonalSettingsPage(page);
      const filesPage = new NextcloudFilesPage(page);

      // Prerequisites: Oliver connected (NC→OP + OP→NC) and AMPF folder visible for step 4.
      logInfo('TC-2162', 'Setup: prepareIntegrationUserForDemoStorage (AMPF)');
      try {
        await prepareIntegrationUserForDemoStorage(page);
      } catch (error: unknown) {
        logError('TC-2162', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step('Log in to Nextcloud as the test user', async () => {
        logInfo('TC-2162', 'Step 1: Logging in to Nextcloud as Oliver Oauth');
        const dashboard = await ncLoginPage.login(
          OLIVER_OAUTH_USER.username,
          OLIVER_OAUTH_USER.password,
        );
        await dashboard.waitForReady();
        expect(await dashboard.isLoggedIn()).toBe(true);
      });

      await test.step('Navigate to Settings -> OpenProject', async () => {
        logInfo('TC-2162', 'Step 2: Navigating to Nextcloud Settings → OpenProject');
        await personalSettingsPage.navigateTo();
        await personalSettingsPage.waitForReady();
        expect(await personalSettingsPage.isConnected()).toBe(true);
      });

      await test.step('Click "Disconnect from OpenProject" button', async () => {
        logInfo('TC-2162', 'Step 3: Disconnecting OpenProject from Nextcloud personal settings');
        await personalSettingsPage.disconnectOpenProject();
        await expect(
          personalSettingsPage.getLocator('ncPersonalSettingsConnectButton').first(),
        ).toBeVisible({ timeout: 15000 });
        expect(await personalSettingsPage.isConnected(500)).toBe(false);
      });

      await test.step(
        'Open Files, select an OpenProject project folder, and link to a work package',
        async () => {
          logInfo(
            'TC-2162',
            'Step 4: Verifying NC Link-to-WP shows no connection after personal disconnect',
          );
          await filesPage.navigateToFiles();
          await filesPage.waitForReady();
          await filesPage.openFolder('OpenProject');
          await filesPage.selectFolder(await ampfProjectFolder());
          await filesPage.clickLinkToWorkPackage();
          await filesPage.waitForNoConnectionModal(20000);
          await expect(filesPage.getNoConnectionTextLocator()).toBeVisible();
          await expect(filesPage.getModalConnectButtonLocator()).toBeVisible();
        },
      );
    },
  );
});

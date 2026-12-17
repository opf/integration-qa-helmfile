import { test, expect, dualSetupTags, skipUnlessSetupMethod, isSetupMethod } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  NextcloudPersonalSettingsPage,
  NextcloudHeaderPage,
  NextcloudFilesPage,
} from '../../../pageobjects/nextcloud';
import {
  deleteIsolatedDemoWorkPackage,
  integrationBrowserUser,
  loginNextcloudAsIntegrationUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';
import { createWorkPackage } from '../../../utils/openproject-api';
import { logInfo, logError } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/error-utils';

test.describe('Work Package Integration - Nextcloud Universal Search', dualSetupTags, () => {
  // Mutates NC personal OP prefs (unified search toggle) — same lock as personal-settings.
  test.describe.configure({ timeout: 300_000, lock: 'nc-personal-settings' });
  let workPackageId: number | undefined;
  let searchQuery = '';

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    'Universal Search for OpenProject Work Packages in Nextcloud Header',
    squashTestCase(2249, { stepCount: 4 }),
    async ({ page }) => {
      const personalSettings = new NextcloudPersonalSettingsPage(page);
      const header = new NextcloudHeaderPage(page);
      const filesPage = new NextcloudFilesPage(page);
      const user = integrationBrowserUser();

      logInfo('TC-2249', 'Setup: preparing integration user %s', user.username);
      try {
        await prepareIntegrationUserForDemoStorage(page, { ampf: false });
        // Search by unique subject — bare numeric id often misses when NC shows DEMO-N only.
        searchQuery = `NC universal search ${Date.now()}`;
        const created = await createWorkPackage({
          projectIdentifier: 'demo-project',
          subject: searchQuery,
        });
        workPackageId = created.id;
      } catch (error: unknown) {
        logError('TC-2249', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step(
        'Ensure Enable unified search for tickets is enabled in personal settings',
        async () => {
          logInfo('TC-2249', 'Step 1: Enabling unified search preference');
          await loginNextcloudAsIntegrationUser(page, {
            redirectPath: '/index.php/settings/user/openproject',
          });
          await personalSettings.waitForReady();
          await personalSettings.toggleUnifiedSearch(true);
          expect(await personalSettings.isUnifiedSearchEnabled()).toBe(true);
          // Provider registration is read on page load.
          await page.reload({ waitUntil: 'domcontentloaded' });
          await personalSettings.waitForReady();
          expect(await personalSettings.isUnifiedSearchEnabled()).toBe(true);
        },
      );

      await test.step('Click the Nextcloud header search icon', async () => {
        logInfo('TC-2249', 'Step 2: Opening unified search');
        await filesPage.navigateToFiles();
        await filesPage.waitForReady();
        await header.openUnifiedSearch();
      });

      await test.step('Type search query for existing work package', async () => {
        logInfo('TC-2249', 'Step 3: Searching for work package %s', searchQuery);
        await header.searchUnified(searchQuery);
      });

      await test.step(
        'Verify OpenProject search result group appears and clicking result redirects to OpenProject',
        async () => {
          logInfo('TC-2249', 'Step 4: Asserting OP search group and redirect');
          await header.verifyOpenProjectSearchGroupVisible();
          await header.clickFirstOpenProjectSearchResultAndAssertRedirect();
        },
      );
    },
  );
});

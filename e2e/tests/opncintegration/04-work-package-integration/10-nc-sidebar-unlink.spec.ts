import { test, expect, dualSetupTags, skipUnlessSetupMethod, isSetupMethod } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  NextcloudFilesPage,
} from '../../../pageobjects/nextcloud';
import {
  OpenProjectWorkPackageFilesTab,
} from '../../../pageobjects/openproject';
import {
  deleteWorkPackageFileLinksByName,
} from '../../../utils/openproject-api';
import {
  uploadNextcloudFile,
  deleteNextcloudFile,
} from '../../../utils/nextcloud-api';
import { logInfo, logError } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/error-utils';
import {
  createIsolatedDemoWorkPackage,
  deleteIsolatedDemoWorkPackage,
  ensureFilesTabNextcloudConnected,
  integrationBrowserUser,
  loginNextcloudAsIntegrationUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

const TEST_FILE_NAME = `nc-sidebar-unlink-${Date.now()}.txt`;
const TEST_FILE_CONTENT = `Sidebar unlink test file created at ${new Date().toISOString()}\n`;

test.describe('Work Package Integration - Nextcloud Sidebar Unlink', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let workPackageId: number | undefined;
  let workPackageSubject = '';

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    const user = integrationBrowserUser();
    if (workPackageId) {
      try {
        await deleteWorkPackageFileLinksByName(workPackageId, TEST_FILE_NAME);
      } catch (err: unknown) {
        logInfo('TC-2251', 'Cleanup link error:', getErrorMessage(err));
      }
    }
    try {
      await deleteNextcloudFile(TEST_FILE_NAME, user);
    } catch (err: unknown) {
      logInfo('TC-2251', 'Cleanup file error:', getErrorMessage(err));
    }
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    'Unlink Work Package from Nextcloud File Details Sidebar',
    squashTestCase(2251, { stepCount: 4 }),
    async ({ page }) => {
      const filesPage = new NextcloudFilesPage(page);
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const user = integrationBrowserUser();

      logInfo('TC-2251', 'Setup: ensuring user session, uploading test file and linking WP');
      try {
        await prepareIntegrationUserForDemoStorage(page);
        const created = await createIsolatedDemoWorkPackage('NC sidebar unlink');
        workPackageId = created.id;
        workPackageSubject = created.subject;
        await uploadNextcloudFile(TEST_FILE_NAME, TEST_FILE_CONTENT, user);
      } catch (error: unknown) {
        logError('TC-2251', 'Setup failed:', getErrorMessage(error));
        throw error;
      }
      const wpId = workPackageId!;

      await test.step(
        'In Nextcloud Files, open File Details for linked file -> click OpenProject tab',
        async () => {
          logInfo('TC-2251', 'Step 1: Logging in to Nextcloud, opening details sidebar and OpenProject tab');
          await loginNextcloudAsIntegrationUser(page, {
            redirectPath: '/index.php/apps/files/files',
          });
          await filesPage.waitForReady();
          await filesPage.openFileDetailsSidebar(TEST_FILE_NAME);
          await filesPage.openSidebarOpenProjectTab();
          // Pre-link if not yet linked
          const isLinked = await filesPage.hasLinkedWorkPackage(wpId);
          if (!isLinked) {
            await filesPage.linkWorkPackageFromSidebar(wpId, workPackageSubject);
          }
          await expect(filesPage.getLocator('filesSidebarLinkedWorkPackages').first()).toBeVisible();
        },
      );

      await test.step('Click Unlink icon next to the work package card', async () => {
        logInfo('TC-2251', 'Step 2: Clicking Unlink icon next to WP #%s', wpId);
        await filesPage.clickUnlinkWorkPackage(wpId);
      });

      await test.step('Confirm unlinking in modal', async () => {
        logInfo('TC-2251', 'Step 3: Confirming unlinking action');
        await filesPage.confirmUnlinkIfPrompted();
        await filesPage.expectLinkedWorkPackageHidden(wpId);
      });

      await test.step(
        'Switch to OpenProject -> Work Package Files tab',
        async () => {
          logInfo('TC-2251', 'Step 4: Verifying file is no longer listed in OpenProject WP Files tab');
          await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);
          const count = await filesTab.countLinkedWorkPackageFiles(TEST_FILE_NAME);
          expect(count).toBe(0);
        },
      );
    },
  );
});

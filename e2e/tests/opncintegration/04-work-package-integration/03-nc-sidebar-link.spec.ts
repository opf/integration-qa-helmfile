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

const TEST_FILE_NAME = `nc-sidebar-link-${Date.now()}.txt`;
const TEST_FILE_CONTENT = `Sidebar link test file created at ${new Date().toISOString()}\n`;

test.describe('Work Package Integration - Nextcloud Sidebar Linking', dualSetupTags, () => {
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
        logInfo('TC-2244', 'Cleanup link error:', getErrorMessage(err));
      }
    }
    try {
      await deleteNextcloudFile(TEST_FILE_NAME, user);
    } catch (err: unknown) {
      logInfo('TC-2244', 'Cleanup file error:', getErrorMessage(err));
    }
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    'Link Work Package from Nextcloud File Details Sidebar',
    squashTestCase(2244, { stepCount: 4 }),
    async ({ page }) => {
      const filesPage = new NextcloudFilesPage(page);
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const user = integrationBrowserUser();

      logInfo('TC-2244', 'Setup: ensuring user session and uploading test file %s', TEST_FILE_NAME);
      try {
        await prepareIntegrationUserForDemoStorage(page);
        const created = await createIsolatedDemoWorkPackage('NC sidebar link');
        workPackageId = created.id;
        workPackageSubject = created.subject;
        await uploadNextcloudFile(TEST_FILE_NAME, TEST_FILE_CONTENT, user);
      } catch (error: unknown) {
        logError('TC-2244', 'Setup failed:', getErrorMessage(error));
        throw error;
      }
      const wpId = workPackageId!;

      await test.step(
        'In Nextcloud Files app, locate target file, click context menu -> Details',
        async () => {
          logInfo('TC-2244', 'Step 1: Logging in to Nextcloud and opening file details sidebar');
          await loginNextcloudAsIntegrationUser(page, {
            redirectPath: '/index.php/apps/files/files',
          });
          await filesPage.waitForReady();
          await filesPage.openFileDetailsSidebar(TEST_FILE_NAME);
        },
      );

      await test.step('Click OpenProject tab in the details sidebar', async () => {
        logInfo('TC-2244', 'Step 2: Activating OpenProject sidebar tab');
        await filesPage.openSidebarOpenProjectTab();
        await expect(filesPage.getLocator('filesSidebarOpenProjectView').first()).toBeVisible();
      });

      await test.step(
        'In the work package search field, type the work package ID or subject and select it from dropdown',
        async () => {
          logInfo('TC-2244', 'Step 3: Searching and linking WP #%s', wpId);
          await filesPage.linkWorkPackageFromSidebar(wpId, workPackageSubject);
          const isLinked = await filesPage.hasLinkedWorkPackage(wpId);
          expect(isLinked).toBe(true);
        },
      );

      await test.step(
        'Switch to OpenProject, open work package, and navigate to Files tab',
        async () => {
          logInfo('TC-2244', 'Step 4: Verifying link appears in OpenProject WP Files tab');
          await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);
          const linkedItem = filesTab.getLinkedWorkPackageFileItem(TEST_FILE_NAME);
          await expect(linkedItem).toBeVisible({ timeout: 20000 });
        },
      );
    },
  );
});

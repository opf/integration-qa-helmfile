import { test, expect, dualSetupTags, skipUnlessSetupMethod, skipUnlessAmpf } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import { NextcloudFilesPage } from '../../../pageobjects/nextcloud';
import { OpenProjectWorkPackageFilesTab } from '../../../pageobjects/openproject';
import {
  waitForAmpfFolderHiddenFromUser,
  waitForAmpfFolderVisibleToUser,
} from '../../../utils/nextcloud-api';
import { ensureUserIsProjectMember } from '../../../utils/openproject-api';
import {
  ensureProjectHasNextcloudStorage,
  ensureUserIsNotProjectMember,
  isProjectNextcloudStorageLinked,
} from '../../../utils/test-helpers';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logError } from '../../../utils/logger';
import {
  ampfProjectFolder,
  demoProbeWorkPackageId,
  ensureFilesTabNextcloudConnected,
  ensureSecondaryIntegrationUserProvisioned,
  loginNextcloudAsSecondaryUser,
  loginOpenProjectAsSecondaryUser,
  loginOpenProjectAsStorageAdmin,
  secondaryIntegrationUser,
} from '../shared';

const DEMO_PROJECT = 'demo-project';

test.describe('AMPF Folder Permission Sync on Member Removal', dualSetupTags, () => {
  test.describe.configure({ timeout: 360_000, lock: 'ampf-membership' });

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test(
    'AMPF Folder Permission Revocation on Member Removal',
    squashTestCase(2270, { stepCount: 3 }),
    async ({ page }) => {
      const bob = secondaryIntegrationUser();
      const filesPage = new NextcloudFilesPage(page);
      const filesTab = new OpenProjectWorkPackageFilesTab(page);

      logInfo(
        'TC-2270',
        'Setup: ensure %s is Demo member with AMPF folder visible',
        bob.username,
      );
      try {
        await ensureSecondaryIntegrationUserProvisioned(page);
        if (!(await isProjectNextcloudStorageLinked(DEMO_PROJECT))) {
          await loginOpenProjectAsStorageAdmin(page);
          await ensureProjectHasNextcloudStorage(DEMO_PROJECT, page);
          await page.context().clearCookies();
        }
        await ensureUserIsProjectMember(bob.username, DEMO_PROJECT, 'Member');
        await loginOpenProjectAsSecondaryUser(page);
        await ensureFilesTabNextcloudConnected(page, filesTab, await demoProbeWorkPackageId(), bob);
        await waitForAmpfFolderVisibleToUser(bob, {
          projectFolder: await ampfProjectFolder(),
          timeoutMs: 120_000,
        });
        await page.context().clearCookies();
      } catch (error: unknown) {
        logError('TC-2270', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step(
        'In OpenProject, remove test user Bob from Demo Project membership',
        async () => {
          logInfo('TC-2270', 'Step 1: Removing %s from Demo Project', bob.username);
          const result = await ensureUserIsNotProjectMember(bob.username, DEMO_PROJECT);
          expect(result.userId).toBeGreaterThan(0);
          expect(result.removed).toBe(true);
          if (bob.email) {
            await ensureUserIsNotProjectMember(bob.email, DEMO_PROJECT).catch(() => undefined);
          }
        },
      );

      await test.step(
        'Await background automatically managed storage sync job execution',
        async () => {
          logInfo('TC-2270', 'Step 2: Waiting for the AMPF folder to hide after member removal');
          await waitForAmpfFolderHiddenFromUser(bob, {
            projectFolder: await ampfProjectFolder(),
            timeoutMs: 120_000,
          });
        },
      );

      await test.step(
        'Log in to Nextcloud as Bob and verify the Demo Project AMPF folder is no longer visible or accessible',
        async () => {
          logInfo('TC-2270', 'Step 3: Verifying AMPF folder hidden in NC UI for %s', bob.username);
          await loginNextcloudAsSecondaryUser(page, {
            redirectPath: '/index.php/apps/files/files',
          });
          await filesPage.waitForReady();

          const openProjectRow = filesPage.getFileRow('OpenProject');
          const openProjectVisible = await openProjectRow
            .isVisible({ timeout: 5000 })
            .catch(() => false);
          if (!openProjectVisible) {
            await expect(openProjectRow).toBeHidden();
            return;
          }

          await filesPage.openFolder('OpenProject');
          await filesPage.waitForReady();
          await expect(filesPage.getFileRow(await ampfProjectFolder())).toBeHidden({ timeout: 15000 });
        },
      );
    },
  );
});

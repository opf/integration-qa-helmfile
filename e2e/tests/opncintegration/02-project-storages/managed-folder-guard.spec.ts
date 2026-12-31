import {
  test,
  expect,
  dualSetupTags,
  skipUnlessSetupMethod,
  skipUnlessAmpf,
} from '../../base-test';
import { NextcloudFilesPage } from '../../../pageobjects/nextcloud';
import { squashTestCase } from '../../../utils/squash-metadata';
import { logInfo } from '../../../utils/logger';
import { waitForAmpfFolderVisibleToUser } from '../../../utils/nextcloud-api';
import {
  ampfProjectFolder,
  integrationBrowserUser,
  loginNextcloudAsIntegrationUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

const GUARD_MESSAGE =
  'This is configured as a project folder on OpenProject and cannot be deleted or renamed.';

test.describe('Managed project folder guard', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test(
    'Managed project folder cannot be deleted or renamed in Nextcloud',
    squashTestCase(990003, { stepCount: 4 }),
    async ({ page }) => {
      const filesPage = new NextcloudFilesPage(page);
      const user = integrationBrowserUser();
      let guardMessage = '';

      await test.step(
        'Log in to Nextcloud as a user who can see the managed project folder',
        async () => {
          await prepareIntegrationUserForDemoStorage(page);
          const projectFolder = await ampfProjectFolder();
          await waitForAmpfFolderVisibleToUser(user, { projectFolder, timeoutMs: 120_000 });
          await loginNextcloudAsIntegrationUser(page, {
            redirectPath: '/index.php/apps/files/files',
          });
          await filesPage.waitForReady();
          await filesPage.openFolder('OpenProject');
          await expect(filesPage.getFileRow(projectFolder)).toBeVisible({ timeout: 20000 });
          logInfo('990003', 'Step 1: Managed folder %s is listed', projectFolder);
        },
      );

      const projectFolder = await ampfProjectFolder();

      await test.step('Try to delete the managed project folder', async () => {
        guardMessage = await filesPage.deleteFolderExpectingProjectFolderGuard(projectFolder);
        await expect(filesPage.getFileRow(projectFolder)).toBeVisible();
        logInfo('990003', 'Step 2: Delete refused for %s', projectFolder);
      });

      await test.step('Try to rename the managed project folder', async () => {
        guardMessage = await filesPage.renameFolderExpectingProjectFolderGuard(
          projectFolder,
          `${projectFolder}-renamed`,
        );
        await filesPage.navigateToFiles();
        await filesPage.waitForReady();
        await filesPage.openFolder('OpenProject');
        await expect(filesPage.getFileRow(projectFolder)).toBeVisible({ timeout: 20000 });
        await expect(filesPage.getFileRow(`${projectFolder}-renamed`)).toBeHidden();
        logInfo('990003', 'Step 3: Rename refused for %s', projectFolder);
      });

      await test.step('Read the message shown for the blocked action', async () => {
        expect(guardMessage).toContain(GUARD_MESSAGE);
        logInfo('990003', 'Step 4: Guard message matched');
      });
    },
  );
});

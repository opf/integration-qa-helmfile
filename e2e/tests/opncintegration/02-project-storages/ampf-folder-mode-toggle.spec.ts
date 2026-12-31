import {
  test,
  expect,
  dualSetupTags,
  skipUnlessSetupMethod,
  skipUnlessAmpf,
  isSetupMethod,
} from '../../base-test';
import {
  OpenProjectProjectListPage,
  OpenProjectProjectStoragesPage,
} from '../../../pageobjects/openproject';
import {
  ensureUserIsProjectMember,
  findProjectByIdentifierOrName,
} from '../../../utils/openproject-api';
import {
  waitForAmpfFolderHiddenFromUser,
  waitForAmpfFolderVisibleToUser,
} from '../../../utils/nextcloud-api';
import { deleteProject, ensureProjectHasNextcloudStorage } from '../../../utils/test-helpers';
import { squashTestCase } from '../../../utils/squash-metadata';
import { logInfo, logWarn } from '../../../utils/logger';
import {
  ensureAmpfStorageSynced,
  integrationBrowserUser,
  loginOpenProjectAsStorageAdmin,
} from '../shared';

test.describe('AMPF folder mode toggle', dualSetupTags, () => {
  test.describe.configure({ timeout: 360_000 });
  let projectIdentifier = '';

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    if (!projectIdentifier) return;
    try {
      const deleted = await deleteProject(projectIdentifier);
      logInfo('[Cleanup] Project "%s" deleted: %s', projectIdentifier, deleted);
    } catch (error: unknown) {
      logWarn('[Cleanup] Failed to delete project "%s":', projectIdentifier, error);
    }
    projectIdentifier = '';
  });

  test(
    'AMPF project folder disappears on No specific folder and reappears when AMPF is restored',
    squashTestCase(2271, { stepCount: 7 }),
    async ({ page }) => {
      const projectList = new OpenProjectProjectListPage(page);
      const storagesPage = new OpenProjectProjectStoragesPage(page);
      const user = integrationBrowserUser();
      projectIdentifier = `ampf-mode-${Date.now()}`;

      await test.step('Log in to OpenProject as a user who can manage project file storages', async () => {
        await loginOpenProjectAsStorageAdmin(page);
      });

      await test.step(
        'Open the project external file storages settings and add Nextcloud with automatically managed permissions',
        async () => {
          await ensureProjectHasNextcloudStorage('demo-project', page);
          await projectList.copyDemoProjectViaUi(projectIdentifier);
          await ensureUserIsProjectMember(user.username, projectIdentifier);
          await storagesPage.navigateToProjectStorages(projectIdentifier);
          if (!(await storagesPage.hasNextcloudStorage())) {
            await storagesPage.addNextcloudStorage();
          }
          await expect(storagesPage.getLocator('nextcloudStorageRow').first()).toBeVisible();
        },
      );

      const project = await findProjectByIdentifierOrName(projectIdentifier);
      if (!project) {
        throw new Error(`Copied project ${projectIdentifier} was not found`);
      }
      const projectFolder = `${project.name} (${project.id})`;

      await test.step('On Nextcloud, locate the managed project folder', async () => {
        await ensureAmpfStorageSynced(page);
        // PullPreview sync clears the browser session after Admin UI Sync now.
        await loginOpenProjectAsStorageAdmin(page);
        await waitForAmpfFolderVisibleToUser(user, { projectFolder, timeoutMs: 120_000 });
      });

      await test.step('Edit the project storage and change folder mode to No specific folder', async () => {
        await storagesPage.navigateToProjectStorages(projectIdentifier);
        await storagesPage.openNextcloudStorageEdit();
        await storagesPage.setProjectFolderModeAndSave('inactive');
        await storagesPage.openNextcloudStorageEdit();
        await expect(storagesPage.getLocator('inactiveFolderModeRadio')).toBeChecked();
        await storagesPage.navigateToProjectStorages(projectIdentifier);
      });

      await test.step('On Nextcloud, re-check the managed project folder', async () => {
        await ensureAmpfStorageSynced(page);
        await loginOpenProjectAsStorageAdmin(page);
        await waitForAmpfFolderHiddenFromUser(user, { projectFolder, timeoutMs: 120_000 });
      });

      await test.step('Change folder mode back to automatically managed permissions', async () => {
        await storagesPage.navigateToProjectStorages(projectIdentifier);
        await storagesPage.openNextcloudStorageEdit();
        await storagesPage.setProjectFolderModeAndSave('automatic');
        await storagesPage.openNextcloudStorageEdit();
        await expect(storagesPage.getLocator('automaticFolderModeRadio')).toBeChecked();
        await storagesPage.navigateToProjectStorages(projectIdentifier);
      });

      await test.step('On Nextcloud, re-check the managed project folder is visible again', async () => {
        await ensureAmpfStorageSynced(page);
        await loginOpenProjectAsStorageAdmin(page);
        await waitForAmpfFolderVisibleToUser(user, { projectFolder, timeoutMs: 120_000 });
      });
    },
  );
});

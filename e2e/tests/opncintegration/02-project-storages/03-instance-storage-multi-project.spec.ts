import { test, expect, dualSetupTags, skipUnlessSetupMethod, isSetupMethod } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  OpenProjectAdminStoragesPage,
  OpenProjectHomePage,
  OpenProjectProjectStoragesPage,
  OpenProjectWorkPackageFilesTab,
} from '../../../pageobjects/openproject';
import {
  loginOpenProjectAsStorageAdmin,
} from '../shared';
import { isProjectNextcloudStorageLinked } from '../../../utils/test-helpers';
import {
  deleteNextcloudProjectStorage,
  findFirstWorkPackageIdInProject,
} from '../../../utils/openproject-api';
import { scrumProject } from '../../../utils/seeded-data';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logWarn } from '../../../utils/logger';

test.describe('Instance Storage Multi-Project Enable', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });

  /** True when this run linked storage that was previously absent — restore in afterAll. */
  let linkedByThisTest = false;

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    if (linkedByThisTest) {
      try {
        const scrum = await scrumProject();
        const removed = await deleteNextcloudProjectStorage(scrum.identifier);
        logInfo(
          '[Cleanup] Restored %s Nextcloud storage link: removed=%s',
          scrum.identifier,
          removed,
        );
      } catch (err: unknown) {
        logWarn(
          '[Cleanup] Failed to remove Nextcloud storage from Scrum: %s',
          getErrorMessage(err),
        );
      }
    }
  });

  test(
    'Enable Storage across Multiple Projects at Instance Level',
    squashTestCase(2259, { stepCount: 5 }),
    async ({ page }) => {
      const adminStorages = new OpenProjectAdminStoragesPage(page);
      const projectStorages = new OpenProjectProjectStoragesPage(page);
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      let homePage: OpenProjectHomePage;

      const scrum = await scrumProject();
      const alreadyLinked = await isProjectNextcloudStorageLinked(scrum.identifier);
      const projectDisplayName = scrum.name;
      const scrumWorkPackageId = await findFirstWorkPackageIdInProject(scrum.identifier);
      if (!scrumWorkPackageId) {
        throw new Error(`No work packages in Scrum project (${scrum.identifier})`);
      }

      await test.step('Log in as Admin and navigate to Administration -> File storages', async () => {
        homePage = await loginOpenProjectAsStorageAdmin(page);
        await homePage.navigateToAdminStoragesSettings();
        await homePage.waitForAdminStoragesSettingsUrl();
        await expect(adminStorages.getLocator('adminStoragesNextcloudLink').first()).toBeVisible();
      });

      await test.step(
        'Open the Nextcloud storage and navigate to Projects tab',
        async () => {
          await adminStorages.openNextcloudStorage();
          await adminStorages.openProjectsTab();
          await expect(adminStorages.getLocator('adminStoragesAddProjectsButton').first()).toBeVisible();
        },
      );

      await test.step('Enable the storage for an additional project', async () => {
        if (alreadyLinked) {
          logInfo(
            'Project %s already has Nextcloud storage; asserting Projects table listing',
            scrum.identifier,
          );
          await adminStorages.expectProjectListed(projectDisplayName);
          return;
        }
        await adminStorages.enableProjectViaAddProjects(projectDisplayName);
        await adminStorages.expectProjectListed(projectDisplayName);
        linkedByThisTest = true;
      });

      await test.step(
        'Navigate to the project storage settings of the added project and verify storage is active',
        async () => {
          await projectStorages.navigateToProjectStorages(scrum.identifier);
          await expect(projectStorages.getLocator('nextcloudStorageRow').first()).toBeVisible({
            timeout: 30000,
          });
          await expect(projectStorages.getLocator('nextcloudStorageRow').first()).toContainText(
            /Nextcloud/i,
          );
        },
      );

      await test.step(
        'Open a work package in the project and verify Files tab displays the Nextcloud storage',
        async () => {
          await filesTab.navigateToProjectWorkPackageFiles(
            scrum.identifier,
            scrumWorkPackageId,
          );
          await filesTab.openWorkPackageFilesTabIfNeeded();
          const dropBox = filesTab.getLocator('workPackageFilesUploadDropBox').first();
          const linkExisting = filesTab.getLocator('linkExistingFilesButton').first();
          const ncLogin = filesTab.getNextcloudLoginButtonLocator();
          await expect
            .poll(
              async () => {
                if (await dropBox.isVisible().catch(() => false)) return 'drop';
                if (await linkExisting.isVisible().catch(() => false)) return 'link';
                if (await ncLogin.isVisible().catch(() => false)) return 'login';
                return null;
              },
              { timeout: 45000 },
            )
            .not.toBeNull();
        },
      );
    },
  );
});

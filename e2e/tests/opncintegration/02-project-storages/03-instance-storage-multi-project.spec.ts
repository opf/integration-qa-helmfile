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
  findProjectByIdentifierOrName,
} from '../../../utils/openproject-api';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logWarn } from '../../../utils/logger';

/** Seeded Scrum demo project — classic key; resolveProjectIdentifier maps OP 18.1+ SCRUM. */
const ADDITIONAL_PROJECT_IDENTIFIER = 'your-scrum-project';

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
        const removed = await deleteNextcloudProjectStorage(ADDITIONAL_PROJECT_IDENTIFIER);
        logInfo(
          '[Cleanup] Restored %s Nextcloud storage link: removed=%s',
          ADDITIONAL_PROJECT_IDENTIFIER,
          removed,
        );
      } catch (err: unknown) {
        logWarn(
          '[Cleanup] Failed to remove Nextcloud storage from %s: %s',
          ADDITIONAL_PROJECT_IDENTIFIER,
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

      const alreadyLinked = await isProjectNextcloudStorageLinked(ADDITIONAL_PROJECT_IDENTIFIER);
      const scrumProject = await findProjectByIdentifierOrName(ADDITIONAL_PROJECT_IDENTIFIER);
      if (!scrumProject) {
        throw new Error(`Seeded Scrum project not found (${ADDITIONAL_PROJECT_IDENTIFIER})`);
      }
      const projectDisplayName = scrumProject.name;
      const scrumWorkPackageId = await findFirstWorkPackageIdInProject(ADDITIONAL_PROJECT_IDENTIFIER);
      if (!scrumWorkPackageId) {
        throw new Error(`No work packages in Scrum project (${scrumProject.identifier})`);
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
            ADDITIONAL_PROJECT_IDENTIFIER,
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
          await projectStorages.navigateToProjectStorages(ADDITIONAL_PROJECT_IDENTIFIER);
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
            ADDITIONAL_PROJECT_IDENTIFIER,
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

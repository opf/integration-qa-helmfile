import { test, expect, dualSetupTags, skipUnlessSetupMethod, skipUnlessAmpf, isSetupMethod } from '../../base-test';
import {
  OpenProjectWorkPackageFilesTab,
  OpenProjectFilePickerModal,
} from '../../../pageobjects/openproject';
import { deleteWorkPackageFileLinksByName } from '../../../utils/openproject-api';
import { deleteNextcloudFile, seedAmpfFolderWithFile } from '../../../utils/nextcloud-api';
import { logInfo } from '../../../utils/logger';
import {
  ampfProjectFolder,
  createIsolatedDemoWorkPackage,
  deleteIsolatedDemoWorkPackage,
  dualSetupSquashCase,
  ensureFilesTabNextcloudConnected,
  integrationBrowserUser,
  isOauth2Setup,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

const SEED_SUFFIX = Date.now();
const SEED_FOLDER = `tc-2165-${SEED_SUFFIX}`;
const SEEDED_FILE = `delete-${SEED_SUFFIX}.md`;

const SSO_TITLE = 'Display and Handle Deleted Nextcloud Files in Files Tab';

const squash = dualSetupSquashCase(
  { id: 2165, title: SSO_TITLE },
  { id: 2235, title: `[oauth2] ${SSO_TITLE}` },
  5,
);

test.describe('Work Package Integration - Deleted Files Handling', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let workPackageId: number | undefined;

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    if (workPackageId) {
      await deleteWorkPackageFileLinksByName(workPackageId, SEEDED_FILE);
    }
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    squash.title,
    squash.details,
    async ({ page }) => {
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const filePicker = new OpenProjectFilePickerModal(page);
      const user = integrationBrowserUser();

      // Prerequisites (not Squash steps): login, membership, storage, Files tab connected.
      logInfo(
        'Deleted-files',
        'Setup: Logging in as %s (%s)',
        user.username,
        isOauth2Setup() ? 'local oauth2' : 'Keycloak SSO',
      );
      const { homePage } = await prepareIntegrationUserForDemoStorage(page, {
        openProjectSession: true,
      });
      await homePage.waitForReady();
      workPackageId = (await createIsolatedDemoWorkPackage('Deleted-files handling')).id;
      const wpId = workPackageId;

      await filesTab.navigateToDemoProjectWorkPackage(wpId);
      await filesTab.waitForDemoProjectWorkPackageUrl();
      await filesTab.openWorkPackageFilesTab();
      await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);

      const projectFolder = await ampfProjectFolder();
      const seededFilePath = `OpenProject/${projectFolder}/${SEED_FOLDER}/${SEEDED_FILE}`;

      await test.step('Log in to Nextcloud and upload file delete.md', async () => {
        logInfo('Deleted-files', 'Step 1: Seeding %s via WebDAV AMPF helper', seededFilePath);
        await seedAmpfFolderWithFile({
          projectFolder,
          folderName: SEED_FOLDER,
          fileName: SEEDED_FILE,
          user,
          content: `# ${SEEDED_FILE}\nSeeded for deleted-files handling.\n`,
        });
      });

      await test.step(
        'Link the file to the Openproject work package from the Nextcloud',
        async () => {
          logInfo('Deleted-files', 'Step 2: Linking %s to WP #%s via file picker', SEEDED_FILE, wpId);
          await filePicker.openLinkExistingFilesPicker();
          await filePicker.waitForLinkPickerReady();
          await expect(filePicker.getLocator('filesPickerModal')).toBeVisible();

          await filePicker.navigateIntoFolder(SEED_FOLDER);
          await expect(
            filePicker.getLocator('filesPickerBreadcrumb').filter({ hasText: SEED_FOLDER }).first()
          ).toBeVisible();
          await expect(
            filePicker.getLocator('filesPickerListItem').filter({ hasText: SEEDED_FILE }).first()
          ).toBeVisible();

          await filePicker.selectFileInPicker(SEEDED_FILE);
          await filePicker.confirmLinkSelection();

          const uploadSuccessMessage = filePicker.getLocator('filesUploadSuccessMessage');
          await uploadSuccessMessage.waitFor({ state: 'visible', timeout: 20000 });
          await expect(uploadSuccessMessage).toContainText('Successfully created 1 file link.');

          const linkedFileItem = filesTab.getLinkedWorkPackageFileItem(SEEDED_FILE);
          await linkedFileItem.waitFor({ state: 'visible', timeout: 15000 });
          await expect(linkedFileItem).toContainText(SEEDED_FILE);
        }
      );

      await test.step('Delete the file from the Nextcloud', async () => {
        logInfo('Deleted-files', 'Step 3: Deleting %s from Nextcloud via WebDAV', seededFilePath);
        await deleteNextcloudFile(seededFilePath, user);
      });

      await test.step(
        'Switch back to OpenProject, go to the work package and open the Files tab',
        async () => {
          logInfo('Deleted-files', 'Step 4: Reloading WP #%s Files tab', wpId);
          await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);
        }
      );

      await test.step('Verify the status of the deleted file item in the Files tab', async () => {
        logInfo('Deleted-files', 'Step 5: Verifying missing/faulty indicator for %s', SEEDED_FILE);
        const linkedFileItem = await filesTab.waitForLinkedWorkPackageFileMissing(SEEDED_FILE);
        await expect(linkedFileItem).toBeVisible();
        await expect(linkedFileItem).toContainText(SEEDED_FILE);
        await expect(filesTab.getLinkedWorkPackageFileFaultyAction(SEEDED_FILE)).toBeVisible();
        await expect(filesTab.getLinkedWorkPackageFileMissingTooltip()).toBeVisible();
      });
    }
  );
});

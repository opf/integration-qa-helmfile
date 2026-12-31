import {
  test,
  expect,
  dualSetupTags,
  skipUnlessSetupMethod,
  skipUnlessAmpf,
  isSetupMethod,
} from '../../base-test';
import {
  OpenProjectWorkPackageFilesTab,
  OpenProjectFilePickerModal,
} from '../../../pageobjects/openproject';
import { deleteWorkPackageFileLinksByName } from '../../../utils/openproject-api';
import { deleteNextcloudFile, seedAmpfFolderWithFile } from '../../../utils/nextcloud-api';
import { squashTestCase } from '../../../utils/squash-metadata';
import { logInfo, logWarn } from '../../../utils/logger';
import {
  ampfProjectFolder,
  createIsolatedDemoWorkPackage,
  deleteIsolatedDemoWorkPackage,
  ensureFilesTabNextcloudConnected,
  integrationBrowserUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

/** Unique suffix keeps parallel reruns from colliding; `&` and spaces are the behaviour under test. */
const SEEDED_FILE = `Q1 & Q2 report ${Date.now()}.md`;

test.describe('Work Package Integration - File name ampersand', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let workPackageId: number | undefined;
  let seededFilePath = '';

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
    if (!seededFilePath) return;
    try {
      await deleteNextcloudFile(seededFilePath, integrationBrowserUser());
    } catch (error: unknown) {
      logWarn('[Cleanup] Failed to delete seeded Nextcloud file "%s":', seededFilePath, error);
    }
    seededFilePath = '';
  });

  test(
    'Link and display file whose name contains &',
    squashTestCase(2278, { stepCount: 5 }),
    async ({ page }) => {
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const filePicker = new OpenProjectFilePickerModal(page);
      const user = integrationBrowserUser();

      await test.step('Log in; open WP Files tab', async () => {
        const { homePage } = await prepareIntegrationUserForDemoStorage(page, {
          openProjectSession: true,
        });
        await homePage.waitForReady();
        workPackageId = (await createIsolatedDemoWorkPackage('File-name ampersand')).id;
        await filesTab.navigateToDemoProjectWorkPackage(workPackageId);
        await filesTab.waitForDemoProjectWorkPackageUrl();
        await filesTab.openWorkPackageFilesTab();
        await ensureFilesTabNextcloudConnected(page, filesTab, workPackageId, user);

        const projectFolder = await ampfProjectFolder();
        seededFilePath = `OpenProject/${projectFolder}/${SEEDED_FILE}`;
        logInfo('TC-2278', 'Step 1: Seeding %s', seededFilePath);
        await seedAmpfFolderWithFile({
          projectFolder,
          fileName: SEEDED_FILE,
          user,
          content: `# ${SEEDED_FILE}\nSeeded for file-name ampersand linking.\n`,
        });
      });

      await test.step('Open link-existing picker; navigate to seeded file', async () => {
        logInfo('TC-2278', 'Step 2: Opening link picker for %s', SEEDED_FILE);
        await filePicker.openLinkExistingFilesPicker();
        await filePicker.waitForLinkPickerReady();
        await expect(filePicker.getLocator('filesPickerModal')).toBeVisible();
        await filePicker.ensureAtAmpfProjectFolder(await ampfProjectFolder());
        const seededRow = filePicker.getLocator('filesPickerListItem').filter({ hasText: SEEDED_FILE }).first();
        await expect(seededRow).toBeVisible({ timeout: 60_000 });
        await expect(seededRow).toContainText(SEEDED_FILE);
        await expect(seededRow).not.toContainText('&amp;');
      });

      await test.step('Select file and confirm', async () => {
        logInfo('TC-2278', 'Step 3: Linking %s', SEEDED_FILE);
        await filePicker.selectFileInPicker(SEEDED_FILE);
        await filePicker.confirmLinkSelection();
        const uploadSuccessMessage = filePicker.getLocator('filesUploadSuccessMessage');
        await uploadSuccessMessage.waitFor({ state: 'visible', timeout: 20000 });
        await expect(uploadSuccessMessage).toContainText('Successfully created 1 file link.');
      });

      await test.step('Assert Files tab row text', async () => {
        logInfo('TC-2278', 'Step 4: Checking Files tab display name for %s', SEEDED_FILE);
        const linkedFileItem = filesTab.getLinkedWorkPackageFileItem(SEEDED_FILE);
        await linkedFileItem.waitFor({ state: 'visible', timeout: 15000 });
        await expect(linkedFileItem).toContainText(SEEDED_FILE);
        await expect(linkedFileItem).not.toContainText('&amp;');
      });

      await test.step('Hover row; confirm Download / Open location / Unlink visible', async () => {
        logInfo('TC-2278', 'Step 5: Hovering linked file %s', SEEDED_FILE);
        await filesTab.hoverLinkedWorkPackageFile(SEEDED_FILE);
        await expect(filesTab.getLinkedWorkPackageFileDownloadAction(SEEDED_FILE)).toBeVisible();
        await expect(filesTab.getLinkedWorkPackageFileOpenLocationAction(SEEDED_FILE)).toBeVisible();
        await expect(filesTab.getLinkedWorkPackageFileRemoveLinkAction(SEEDED_FILE)).toBeVisible();
      });
    },
  );
});

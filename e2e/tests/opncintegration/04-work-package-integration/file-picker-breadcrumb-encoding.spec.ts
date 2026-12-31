import { test, expect, dualSetupTags, skipUnlessSetupMethod, skipUnlessAmpf, isSetupMethod } from '../../base-test';
import {
  OpenProjectWorkPackageFilesTab,
  OpenProjectFilePickerModal,
} from '../../../pageobjects/openproject';
import { deleteWorkPackageFileLinksByName } from '../../../utils/openproject-api';
import { deleteNextcloudFile, seedAmpfFolderWithFile } from '../../../utils/nextcloud-api';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  ampfProjectFolder,
  createIsolatedDemoWorkPackage,
  deleteIsolatedDemoWorkPackage,
  ensureFilesTabNextcloudConnected,
  integrationBrowserUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

const AMPERSAND_FOLDER = 'R&D';
const SEEDED_FILE = `breadcrumb-amp-${Date.now()}.md`;

test.describe('Work Package Integration - File Picker Breadcrumb Encoding', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let workPackageId: number | undefined;

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    const user = integrationBrowserUser();
    const projectFolder = await ampfProjectFolder();
    if (workPackageId) {
      await deleteWorkPackageFileLinksByName(workPackageId, SEEDED_FILE);
    }
    await deleteNextcloudFile(
      `OpenProject/${projectFolder}/${AMPERSAND_FOLDER}/${SEEDED_FILE}`,
      user,
    );
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    'File picker breadcrumb navigation through folder with & in the name',
    squashTestCase(2276, { stepCount: 6 }),
    async ({ page }) => {
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const filePicker = new OpenProjectFilePickerModal(page);
      const user = integrationBrowserUser();

      await test.step('Log in to OpenProject as a user connected to Nextcloud', async () => {
        const { homePage } = await prepareIntegrationUserForDemoStorage(page, {
          openProjectSession: true,
        });
        await homePage.waitForReady();
      });

      workPackageId = (await createIsolatedDemoWorkPackage('File-picker breadcrumb')).id;
      const wpId = workPackageId;
      const projectFolder = await ampfProjectFolder();

      await test.step('Open a work package and go to the Files tab', async () => {
        await filesTab.navigateToDemoProjectWorkPackage(wpId);
        await filesTab.waitForDemoProjectWorkPackageUrl();
        await filesTab.openWorkPackageFilesTab();
        await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);
        await seedAmpfFolderWithFile({
          projectFolder,
          folderName: AMPERSAND_FOLDER,
          fileName: SEEDED_FILE,
          user,
        });
      });

      await test.step(
        'Open the link-existing file picker; navigate into the AMPF project folder then into the folder with &',
        async () => {
          await filePicker.openLinkExistingFilesPicker();
          await filePicker.waitForLinkPickerReady();
          await filePicker.ensureAtAmpfProjectFolder(projectFolder);
          await filePicker.navigateIntoFolder(AMPERSAND_FOLDER);
          await expect(
            filePicker.getLocator('filesPickerBreadcrumb').filter({ hasText: AMPERSAND_FOLDER }).first(),
          ).toBeVisible();
          await expect(
            filePicker.getLocator('filesPickerBreadcrumb').filter({ hasText: '%26' }),
          ).toHaveCount(0);
          await expect(
            filePicker.getLocator('filesPickerListItem').filter({ hasText: SEEDED_FILE }).first(),
          ).toBeVisible();
        },
      );

      await test.step('Click the parent breadcrumb (project folder / OpenProject ancestor)', async () => {
        await filePicker.clickBreadcrumb(projectFolder);
        await expect(
          filePicker.getLocator('filesPickerListItem').filter({ hasText: AMPERSAND_FOLDER }).first(),
        ).toBeVisible();
        await expect(filePicker.getLocator('filesPickerNoConnectionError')).toHaveCount(0);
      });

      await test.step('Navigate into the & folder again via the list', async () => {
        await filePicker.navigateIntoFolder(AMPERSAND_FOLDER);
        await expect(
          filePicker.getLocator('filesPickerListItem').filter({ hasText: SEEDED_FILE }).first(),
        ).toBeVisible();
      });

      await test.step('Select report.md and confirm the link', async () => {
        await filePicker.selectFileInPicker(SEEDED_FILE);
        await filePicker.confirmLinkSelection();
        const uploadSuccessMessage = filePicker.getLocator('filesUploadSuccessMessage');
        await uploadSuccessMessage.waitFor({ state: 'visible', timeout: 20000 });
        await expect(uploadSuccessMessage).toContainText('Successfully created 1 file link.');
        const linkedFileItem = filesTab.getLinkedWorkPackageFileItem(SEEDED_FILE);
        await linkedFileItem.waitFor({ state: 'visible', timeout: 15000 });
        await expect(linkedFileItem).toContainText(SEEDED_FILE);
      });
    },
  );
});

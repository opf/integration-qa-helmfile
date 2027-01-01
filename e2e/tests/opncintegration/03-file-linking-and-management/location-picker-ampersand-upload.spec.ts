import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
import {
  deleteNextcloudFile,
  downloadNextcloudFileText,
  ensureNextcloudFolder,
} from '../../../utils/nextcloud-api';
import { squashTestCase } from '../../../utils/squash-metadata';
import { logInfo } from '../../../utils/logger';
import {
  ampfProjectFolder,
  createIsolatedDemoWorkPackage,
  deleteIsolatedDemoWorkPackage,
  ensureFilesTabNextcloudConnected,
  integrationBrowserUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';

const RUN_ID = Date.now();
const AMPERSAND_FOLDER = `R&D-${RUN_ID}`;
const UPLOAD_FILE = `edge-amp-${RUN_ID}.md`;
const UPLOAD_BODY = readFileSync(resolve(process.cwd(), 'fixtures/op-to-nc-upload-test.md'), 'utf8');

test.describe('Files Tab Management - Location picker ampersand upload', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let workPackageId: number | undefined;
  let uploadedPath = '';

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    const user = integrationBrowserUser();
    if (workPackageId) {
      await deleteWorkPackageFileLinksByName(workPackageId, UPLOAD_FILE);
    }
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
    if (!uploadedPath) return;
    await deleteNextcloudFile(uploadedPath, user);
    await deleteNextcloudFile(uploadedPath.slice(0, uploadedPath.lastIndexOf('/')), user);
  });

  test(
    'Upload file into Nextcloud folder with & via location picker',
    squashTestCase(2277, { stepCount: 6 }),
    async ({ page }) => {
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      const filePicker = new OpenProjectFilePickerModal(page);
      const user = integrationBrowserUser();

      const { homePage } = await prepareIntegrationUserForDemoStorage(page, {
        openProjectSession: true,
      });
      await homePage.waitForReady();
      workPackageId = (await createIsolatedDemoWorkPackage('Location-picker ampersand upload')).id;
      const wpId = workPackageId;
      const projectFolder = await ampfProjectFolder();
      const folderPath = `OpenProject/${projectFolder}/${AMPERSAND_FOLDER}`;
      uploadedPath = `${folderPath}/${UPLOAD_FILE}`;

      await test.step('Log in and open the work package Files tab', async () => {
        logInfo('TC-2277', 'Step 1: Opening Files tab for WP #%s', wpId);
        await filesTab.navigateToDemoProjectWorkPackage(wpId);
        await filesTab.waitForDemoProjectWorkPackageUrl();
        await filesTab.openWorkPackageFilesTab();
        await ensureFilesTabNextcloudConnected(page, filesTab, wpId, user);
        await ensureNextcloudFolder(folderPath, user);
      });

      await test.step('Choose Upload files and select a new unique file', async () => {
        logInfo('TC-2277', 'Step 2: Uploading %s', UPLOAD_FILE);
        await filePicker.openFilesPickerWithUpload(UPLOAD_FILE);
        await filePicker.waitForFilesPickerReady(UPLOAD_FILE);
        await expect(filePicker.getLocator('filesPickerModal')).toBeVisible();
      });

      await test.step(
        'Navigate into the AMPF project folder then into the folder with &',
        async () => {
          logInfo('TC-2277', 'Step 3: Opening location %s', AMPERSAND_FOLDER);
          await filePicker.ensureAtAmpfProjectFolder(projectFolder);
          await filePicker.navigateIntoFolder(AMPERSAND_FOLDER);
          await expect(
            filePicker.getLocator('filesPickerBreadcrumb').filter({ hasText: AMPERSAND_FOLDER }).first(),
          ).toBeVisible();
          await expect(
            filePicker.getLocator('filesPickerBreadcrumb').filter({ hasText: '%26' }),
          ).toHaveCount(0);
        },
      );

      const failedStorageCalls: string[] = [];
      const onStorageResponse = (response: { url: () => string; status: () => number }) => {
        const url = response.url();
        if (url.includes('/api/v3/storages/') && response.status() >= 400) {
          failedStorageCalls.push(`${response.status()} ${url}`);
        }
      };

      await test.step('Confirm location', async () => {
        logInfo('TC-2277', 'Step 4: Confirming upload location');
        page.on('response', onStorageResponse);
        await filePicker.confirmFilesPickerOptionalReplace();
        const uploadSuccessMessage = filePicker.getLocator('filesUploadSuccessMessage');
        await uploadSuccessMessage.waitFor({ state: 'visible', timeout: 20000 });
        expect(failedStorageCalls).toEqual([]);
      });

      await test.step('Wait for upload success', async () => {
        logInfo('TC-2277', 'Step 5: Waiting for linked file %s', UPLOAD_FILE);
        try {
          const uploadSuccessMessage = filePicker.getLocator('filesUploadSuccessMessage');
          await expect(uploadSuccessMessage).toContainText('Successfully created 1 file link.');
          const linkedFileItem = filesTab.getLinkedWorkPackageFileItem(UPLOAD_FILE);
          await linkedFileItem.waitFor({ state: 'visible', timeout: 15000 });
          await expect(linkedFileItem).toContainText(UPLOAD_FILE);
          expect(failedStorageCalls).toEqual([]);
        } finally {
          page.off('response', onStorageResponse);
        }
      });

      await test.step('Verify the file exists under the & folder in Nextcloud', async () => {
        logInfo('TC-2277', 'Step 6: Reading %s via WebDAV', uploadedPath);
        const remoteBody = await downloadNextcloudFileText(uploadedPath, user);
        expect(remoteBody).toBe(UPLOAD_BODY);
      });
    },
  );
});

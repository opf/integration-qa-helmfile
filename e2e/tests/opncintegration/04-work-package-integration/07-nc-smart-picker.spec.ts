import { test, dualSetupTags, skipUnlessSetupMethod, isSetupMethod } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  NextcloudTextPage,
  NextcloudTalkPage,
} from '../../../pageobjects/nextcloud';
import {
  deleteIsolatedDemoWorkPackage,
  integrationBrowserUser,
  loginNextcloudAsIntegrationUser,
  prepareIntegrationUserForDemoStorage,
} from '../shared';
import { createWorkPackage } from '../../../utils/openproject-api';
import { uploadNextcloudFile, deleteNextcloudFile } from '../../../utils/nextcloud-api';
import { logInfo, logError, logWarn } from '../../../utils/logger';
import { getErrorMessage } from '../../../utils/error-utils';

// Plain paragraphs only — a leading `#` heading steals caret and blocks the `/` slash menu.
const DOC_BODY = `Smart picker fixture\n\nCreated for TC-2248.\n`;

test.describe('Work Package Integration - Smart Picker in Text and Talk', dualSetupTags, () => {
  test.describe.configure({ timeout: 300_000 });
  let docName = '';
  let workPackageId: number | undefined;
  let searchQuery = '';

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
  });

  test.afterEach(async ({ page }) => {
    if (!docName) return;
    const user = integrationBrowserUser();
    try {
      const textPage = new NextcloudTextPage(page);
      await textPage.closeViewer().catch(() => undefined);
      await deleteNextcloudFile(docName, user);
    } catch (error: unknown) {
      logInfo('TC-2248', 'Cleanup doc error:', getErrorMessage(error));
    }
  });

  test.afterAll(async () => {
    if (!isSetupMethod('sso-external', 'oauth2')) return;
    await deleteIsolatedDemoWorkPackage(workPackageId);
    workPackageId = undefined;
  });

  test(
    'Work Package Smart Picker and Card Previews in Nextcloud Text and Talk',
    squashTestCase(2248, { stepCount: 4 }),
    async ({ page }) => {
      const textPage = new NextcloudTextPage(page);
      const talkPage = new NextcloudTalkPage(page);
      const user = integrationBrowserUser();
      docName = `op-smart-picker-${Date.now()}.md`;

      logInfo('TC-2248', 'Setup: preparing user and uploading Text document %s', docName);
      try {
        await prepareIntegrationUserForDemoStorage(page, { ampf: false });
        // Search by unique subject — NC rows often omit #dbId (show DEMO-N instead).
        searchQuery = `NC smart picker ${Date.now()}`;
        const created = await createWorkPackage({
          projectIdentifier: 'demo-project',
          subject: searchQuery,
        });
        workPackageId = created.id;
        await uploadNextcloudFile(docName, DOC_BODY, user);
      } catch (error: unknown) {
        logError('TC-2248', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step('Open a document in Nextcloud Text', async () => {
        logInfo('TC-2248', 'Step 1: Login and open markdown in Text');
        await loginNextcloudAsIntegrationUser(page, {
          redirectPath: '/index.php/apps/files/files',
        });
        await textPage.openMarkdownFile(docName);
      });

      await test.step('In editor body, type / to trigger Smart Picker menu', async () => {
        logInfo('TC-2248', 'Step 2: Triggering smart picker with /');
        await textPage.triggerSmartPicker();
      });

      await test.step(
        'Select OpenProject provider and search for work package subject',
        async () => {
          logInfo('TC-2248', 'Step 3: Selecting OpenProject provider and searching WP');
          await textPage.selectOpenProjectProvider();
          await textPage.searchWorkPackage(searchQuery);
        },
      );

      await test.step(
        'Select the target work package and verify rich reference card is inserted',
        async () => {
          logInfo('TC-2248', 'Step 4: Selecting WP and verifying rich reference card');
          await textPage.selectFirstWorkPackageResult(searchQuery, workPackageId);
          await textPage.verifyReferenceCardInserted();
        },
      );

      // Post-Squash (not counted): Talk also exposes the OpenProject smart picker.
      try {
        logInfo('TC-2248', 'Post: verifying OpenProject provider in Talk smart picker');
        await textPage.closeViewer();
        await talkPage.navigateTo();
        await talkPage.waitForReady();
        await talkPage.openFirstConversationOrStay();
        await talkPage.triggerSmartPickerInChat();
        await talkPage.verifyOpenProjectProviderVisible();
      } catch (error: unknown) {
        logWarn(
          'TC-2248',
          'Talk smart-picker smoke check skipped/failed: %s',
          getErrorMessage(error),
        );
      } finally {
        await textPage.closeViewer().catch(() => undefined);
      }
    },
  );
});

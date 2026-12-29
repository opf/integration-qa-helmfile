import { test, expect, dualSetupTags, skipUnlessSetupMethod, skipUnlessAmpf } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import { NextcloudFilesPage } from '../../../pageobjects/nextcloud';
import { waitForAmpfFolderVisibleToUser } from '../../../utils/nextcloud-api';
import { ensureUserIsProjectMember, findOpenProjectUser } from '../../../utils/openproject-api';
import {
  ensureProjectHasNextcloudStorage,
  ensureUserIsNotProjectMember,
  isProjectNextcloudStorageLinked,
} from '../../../utils/test-helpers';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logError, logWarn } from '../../../utils/logger';
import {
  ampfProjectFolder,
  ensureAmpfStorageSynced,
  ensureSecondaryIntegrationUserProvisioned,
  loginNextcloudAsSecondaryUser,
  loginOpenProjectAsStorageAdmin,
  secondaryIntegrationUser,
} from '../shared';

const DEMO_PROJECT = 'demo-project';

test.describe('AMPF Folder Permission Sync on Member Addition', dualSetupTags, () => {
  test.describe.configure({ timeout: 360_000, lock: 'ampf-membership' });

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test(
    'AMPF Folder Permission Synchronization on Member Addition',
    squashTestCase(2262, { stepCount: 5 }),
    async ({ page }) => {
      const bob = secondaryIntegrationUser();
      const filesPage = new NextcloudFilesPage(page);

      logInfo('TC-2262', 'Setup: provision %s and ensure not a Demo member', bob.username);
      try {
        await ensureSecondaryIntegrationUserProvisioned(page);
        if (!(await isProjectNextcloudStorageLinked(DEMO_PROJECT))) {
          await loginOpenProjectAsStorageAdmin(page);
          await ensureProjectHasNextcloudStorage(DEMO_PROJECT, page);
          await page.context().clearCookies();
        }
        await ensureUserIsNotProjectMember(bob.username, DEMO_PROJECT);
        if (bob.email) {
          await ensureUserIsNotProjectMember(bob.email, DEMO_PROJECT).catch(() => undefined);
        }
      } catch (error: unknown) {
        logError('TC-2262', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step(
        'Identify a secondary test user Bob who is not yet a member of Demo Project',
        async () => {
          logInfo('TC-2262', 'Step 1: Secondary user is %s', bob.username);
          expect(bob.username.length).toBeGreaterThan(0);
        },
      );

      await test.step('In OpenProject, add Bob as Member to Demo Project', async () => {
        logInfo('TC-2262', 'Step 2: Adding %s as Demo Project Member', bob.username);
        const result = await ensureUserIsProjectMember(bob.username, DEMO_PROJECT, 'Member');
        expect(result.userId).toBeGreaterThan(0);
      });

      await test.step(
        'Await background automatically managed storage sync job execution',
        async () => {
          logInfo('TC-2262', 'Step 3: Running AMPF sync job then waiting for folder visibility');
          await ensureAmpfStorageSynced(page);
          try {
            await waitForAmpfFolderVisibleToUser(bob, {
              projectFolder: await ampfProjectFolder(),
            });
          } catch (error: unknown) {
            // shortcut: temporary OP membership dump with the AMPF waiter; remove after the cause is known.
            const opUser = await findOpenProjectUser(bob.username).catch(() => undefined)
              ?? (bob.email ? await findOpenProjectUser(bob.email).catch(() => undefined) : undefined);
            logWarn(
              'TC-2262 AMPF visibility failed for %s; OP user id=%s login=%s email=%s; %s',
              bob.username,
              opUser?.id ?? 'missing',
              opUser?.login ?? 'missing',
              opUser?.email ?? 'missing',
              getErrorMessage(error),
            );
            throw error;
          }
        },
      );

      await test.step('Log in to Nextcloud as Bob and navigate to Files app', async () => {
        logInfo('TC-2262', 'Step 4: Logging into Nextcloud as %s', bob.username);
        await loginNextcloudAsSecondaryUser(page, {
          redirectPath: '/index.php/apps/files/files',
        });
        await filesPage.waitForReady();
      });

      await test.step(
        'Verify the Demo Project AMPF folder is now visible and accessible to Bob',
        async () => {
          const folder = await ampfProjectFolder();
          logInfo('TC-2262', 'Step 5: Opening AMPF folder %s', folder);
          await filesPage.openFolder('OpenProject');
          await filesPage.openFolder(folder);
          await filesPage.waitForReady();
        },
      );
    },
  );
});

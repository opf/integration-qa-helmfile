import { test, dualSetupTags, skipUnlessSetupMethod, skipUnlessAmpf } from '../../base-test';
import { squashTestCase } from '../../../utils/squash-metadata';
import {
  OpenProjectWorkPackageFilesTab,
} from '../../../pageobjects/openproject';
import { ensureUserIsProjectMember } from '../../../utils/openproject-api';
import {
  E2E_NO_FILES_ROLE,
  revokeAmpfAccessByStrippingFilePermissions,
} from '../../../utils/openproject-oauth-tokens';
import { ensureProjectHasNextcloudStorage } from '../../../utils/test-helpers';
import { getErrorMessage } from '../../../utils/error-utils';
import { logInfo, logError } from '../../../utils/logger';
import {
  demoProbeWorkPackageId,
  ensureAmpfStorageSynced,
  ensureE2ENoFilesProjectRole,
  ensureFilesTabNextcloudConnected,
  ensureSecondaryIntegrationUserProvisioned,
  loginOpenProjectAsSecondaryUser,
  secondaryIntegrationUser,
} from '../shared';

const DEMO_PROJECT = 'demo-project';

test.describe('Permission Boundary Enforcement in Files Tab', dualSetupTags, () => {
  test.describe.configure({ timeout: 360_000, lock: 'ampf-membership' });

  test.beforeEach(() => {
    skipUnlessSetupMethod('sso-external', 'oauth2');
    skipUnlessAmpf();
  });

  test(
    'Permission Boundary Enforcement in Files Tab (User Without Nextcloud Permission)',
    squashTestCase(2266, { stepCount: 4 }),
    async ({ page }) => {
      const user = secondaryIntegrationUser();
      const filesTab = new OpenProjectWorkPackageFilesTab(page);

      logInfo(
        'TC-2266',
        'Setup: %s as OP member with Files OAuth, then strip file perms + AMPF sync',
        user.username,
      );
      try {
        await ensureSecondaryIntegrationUserProvisioned(page);
        await ensureProjectHasNextcloudStorage(DEMO_PROJECT, undefined);
        await ensureUserIsProjectMember(user.username, DEMO_PROJECT, 'Member');
        await loginOpenProjectAsSecondaryUser(page);
        const probeWpId = await demoProbeWorkPackageId();
        await filesTab.navigateToDemoProjectWorkPackage(probeWpId);
        await filesTab.openWorkPackageFilesTabIfNeeded();
        await ensureFilesTabNextcloudConnected(page, filesTab, probeWpId, user);
        // AMPF re-grants NC ACL for Member+read_files; strip OP file perms then sync.
        // kubectl rails when available; else Admin UI role + membership API + Sync now (CI/Docker).
        if (!(await revokeAmpfAccessByStrippingFilePermissions(user.username, DEMO_PROJECT))) {
          logInfo('TC-2266', 'kubectl unavailable — using API/UI path for role strip + Sync now');
          await ensureE2ENoFilesProjectRole(page);
          await ensureUserIsProjectMember(user.username, DEMO_PROJECT, E2E_NO_FILES_ROLE);
          await ensureAmpfStorageSynced(page);
        }
        await page.context().clearCookies();
      } catch (error: unknown) {
        logError('TC-2266', 'Setup failed:', getErrorMessage(error));
        throw error;
      }

      await test.step(
        'Log in as a user who has OP work package access but lacks Nextcloud folder permissions',
        async () => {
          logInfo('TC-2266', 'Step 1: Logging in as %s', user.username);
          await loginOpenProjectAsSecondaryUser(page);
        },
      );

      await test.step('Navigate to target work package Files tab', async () => {
        const probeWpId = await demoProbeWorkPackageId();
        logInfo('TC-2266', 'Step 2: Opening Demo WP #%s Files tab', probeWpId);
        await filesTab.navigateToDemoProjectWorkPackageFiles(probeWpId);
        await filesTab.openWorkPackageFilesTabIfNeeded();
      });

      await test.step(
        'Verify permission boundary notice or access-restricted indicator is displayed',
        async () => {
          logInfo('TC-2266', 'Step 3: Asserting Nextcloud upload/link actions are hidden');
          await filesTab.verifyAccessRestrictedNotice(30000);
        },
      );

      await test.step(
        'Verify user is prevented from uploading or deleting files in the restricted folder',
        async () => {
          logInfo('TC-2266', 'Step 4: Asserting upload is blocked under restriction');
          await filesTab.expectUploadRestricted();
        },
      );
    },
  );
});

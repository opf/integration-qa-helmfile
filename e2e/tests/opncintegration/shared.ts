import { expect, Page } from '@playwright/test';
import {
  ALICE_USER,
  BOB_OAUTH_USER,
  BRIAN_USER,
  NC_ADMIN_USER,
  OLIVER_OAUTH_USER,
  OP_ADMIN_USER,
  SSO_STORAGE_ADMIN_USER,
  type TestUser,
} from '../../utils/test-users';
import { logInfo, logWarn } from '../../utils/logger';
import { testConfig } from '../../utils/config';
import { resolveEnvName, resolveHosts } from '../../utils/env-hosts';
import { hostUrlPattern, resolveServiceOrigin } from '../../utils/url-helpers';
import { squashTestCase } from '../../utils/squash-metadata';
import {
  ensureWithRecovery,
  invalidatePersona,
  personaFileExists,
  savePersona,
  type AuthPersona,
  type SessionOptions,
} from '../../utils/auth-session';
import {
  deleteUploadedTestFile,
  ensureProjectHasNextcloudStorage,
  ensureUserIsProjectMember,
  isProjectNextcloudStorageLinked,
  waitForNextcloudStorageHealthy,
} from '../../utils/test-helpers';
import {
  createWorkPackage,
  deleteWorkPackage,
  deleteWorkPackageFileLinksByName,
  ensureOpenProjectLocalUser,
  findOpenProjectRoleByName,
  findOpenProjectUser,
  listWorkPackageFileLinks,
  setUserAdmin,
} from '../../utils/openproject-api';
import {
  ensureKeycloakRealmUser,
  ensureNextcloudLocalUser,
  isNextcloudUserConnectedToOpenProject,
  waitForAmpfFolderVisibleToUser,
} from '../../utils/nextcloud-api';
import {
  OpenProjectAdminRolesPage,
  OpenProjectAdminStoragesPage,
  OpenProjectHomePage,
  OpenProjectLoginPage,
  OpenProjectWorkPackageFilesTab,
} from '../../pageobjects/openproject';
import {
  NextcloudDashboardPage,
  NextcloudLoginPage,
  NextcloudPersonalSettingsPage,
} from '../../pageobjects/nextcloud';
import {
  E2E_NO_FILES_ROLE,
  runAutomaticallyManagedStorageSync,
} from '../../utils/openproject-oauth-tokens';
import {
  ampfProjectFolder,
  demoProbeWorkPackageId,
  demoProject,
} from '../../utils/seeded-data';

export { ampfProjectFolder, demoProbeWorkPackageId, demoProject, scrumProject } from '../../utils/seeded-data';

export type { SessionOptions } from '../../utils/auth-session';

export const ALICE_IDENTIFIERS = [
  ALICE_USER.username,
  ALICE_USER.email,
  `${ALICE_USER.username}@example.com`,
].filter((identifier, index, all): identifier is string => {
  return Boolean(identifier) && all.indexOf(identifier) === index;
});

export const uploadedFileName = `op-to-nc-upload-${Date.now()}.md`;
export const keepBothSiblingPattern = (() => {
  const dot = uploadedFileName.lastIndexOf('.');
  const stem = dot > 0 ? uploadedFileName.slice(0, dot) : uploadedFileName;
  const ext = dot > 0 ? uploadedFileName.slice(dot) : '';
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escape(stem)} \\(\\d+\\)${escape(ext)}`);
})();
export const replacedFileBody = Buffer.from(
  `## collision-replace-marker\nReplaced body ${Date.now()}\n`,
  'utf8'
);

export async function cleanupCollisionArtifacts(workPackageId: number): Promise<void> {
  const names = new Set<string>([uploadedFileName]);
  try {
    const links = await listWorkPackageFileLinks(workPackageId);
    for (const link of links) {
      const name = link.originData?.name ?? link._links.self.title;
      if (name && keepBothSiblingPattern.test(name)) {
        names.add(name);
      }
    }
  } catch (err: unknown) {
    logWarn('[Cleanup] Failed to list work package file links:', err);
  }

  for (const name of names) {
    try {
      const deletedLinks = await deleteWorkPackageFileLinksByName(workPackageId, name);
      logInfo(`[Cleanup] Deleted file links for ${name}:`, deletedLinks);
    } catch (err: unknown) {
      logWarn(`[Cleanup] Failed to delete file links for ${name}:`, err);
    }

    try {
      const folder = await ampfProjectFolder();
      await deleteUploadedTestFile(name, folder, integrationBrowserUser());
      logInfo(`[Cleanup] Deleted ${name} from ${folder}`);
    } catch (err: unknown) {
      logWarn(`[Cleanup] Failed to delete ${name} from Nextcloud:`, err);
    }
  }
}

/** Create a Demo-project work package for parallel-safe Files-tab / link tests. */
export async function createIsolatedDemoWorkPackage(
  label: string,
): Promise<{ id: number; subject: string }> {
  const project = await demoProject();
  const subject = `${label} ${Date.now()}`;
  const created = await createWorkPackage({
    projectIdentifier: project.identifier,
    subject,
  });
  return { id: created.id, subject };
}

export async function deleteIsolatedDemoWorkPackage(
  workPackageId: number | undefined,
): Promise<void> {
  if (!workPackageId) return;
  try {
    await deleteWorkPackage(workPackageId);
  } catch (err: unknown) {
    logWarn('[Cleanup] Failed to delete isolated WP #', workPackageId, err);
  }
}

export async function withAliceIdentifier<T>(
  action: (identifier: string) => Promise<T>
): Promise<T> {
  let lastError: unknown;
  for (const identifier of ALICE_IDENTIFIERS) {
    try {
      return await action(identifier);
    } catch (error: unknown) {
      lastError = error;
      if (!(error instanceof Error) || !error.message.includes('not found via API')) {
        throw error;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('OpenProject user for Alice not found via API');
}

export async function ensureAliceIsDemoProjectMember(): Promise<void> {
  const project = await demoProject();
  await withAliceIdentifier((identifier) =>
    ensureUserIsProjectMember(identifier, project.identifier)
  );
}

/** Baseline: Alice is a plain SSO member, never an OP admin (admin UI uses storage-admin). */
export async function ensureAliceIsNotAdmin(): Promise<void> {
  await withAliceIdentifier(async (identifier) => {
    const user = await findOpenProjectUser(identifier);
    if (!user) {
      throw new Error('OpenProject user for Alice not found via API');
    }
    if (user.admin) {
      await setUserAdmin(user.id, false);
      logInfo('Reset Alice to non-admin (baseline)');
    }
  });
}

/** True when the stack is SETUP_METHOD=oauth2. */
export function isOauth2Setup(): boolean {
  return testConfig.setupMethod === 'oauth2';
}

/**
 * Browser user for dual-setup specs: Alice (Keycloak SSO) or Oliver (local oauth2).
 * Switch inside the same Squash case — do not duplicate TCs per setup method.
 */
export function integrationBrowserUser(): TestUser {
  return isOauth2Setup() ? OLIVER_OAUTH_USER : ALICE_USER;
}

/**
 * Secondary integration user (AMPF member sync / permission boundary):
 * Bob on oauth2, Brian on Keycloak SSO.
 */
export function secondaryIntegrationUser(): TestUser {
  return isOauth2Setup() ? BOB_OAUTH_USER : BRIAN_USER;
}

/**
 * Pick Squash title + ID for the current SETUP_METHOD so each mode reports to its own case.
 * SSO titles must stay unchanged (existing Squash automated references).
 */
export function dualSetupSquashCase(
  sso: { id: number; title: string },
  oauth2: { id: number; title: string },
  stepCount: number,
): { title: string; details: ReturnType<typeof squashTestCase> } {
  const { id, title } = isOauth2Setup() ? oauth2 : sso;
  return { title, details: squashTestCase(id, { stepCount }) };
}

async function uiLoginOpenProjectAsStorageAdmin(page: Page): Promise<OpenProjectHomePage> {
  const loginPage = new OpenProjectLoginPage(page);
  const homePage = new OpenProjectHomePage(page);

  if (isOauth2Setup()) {
    await loginPage.login(OP_ADMIN_USER.username, OP_ADMIN_USER.password);
    await homePage.waitForReady();
    return homePage;
  }

  await ensureKeycloakRealmUser(SSO_STORAGE_ADMIN_USER);
  await loginPage.navigateTo();
  const keycloakLoginPage = await loginPage.clickKeycloakAuthButton();
  await keycloakLoginPage.loginAsUser(
    SSO_STORAGE_ADMIN_USER.username,
    SSO_STORAGE_ADMIN_USER.password,
  );
  await homePage.waitForReady();
  await elevateSsoStorageAdmin();
  // Reload so Rails picks up the admin flag on this session.
  await homePage.navigateTo();
  await homePage.waitForReady();
  await homePage.navigateToAdminStoragesSettings();
  await homePage.waitForAdminStoragesSettingsUrl();
  await captureNextcloudIntoContext(page, SSO_STORAGE_ADMIN_USER);
  await homePage.navigateTo();
  await homePage.waitForReady();
  return homePage;
}

/** After Keycloak JIT, elevate the dedicated SSO storage admin. Alice stays non-admin. */
async function elevateSsoStorageAdmin(): Promise<void> {
  await expect
    .poll(async () => Boolean(await findOpenProjectUser(SSO_STORAGE_ADMIN_USER.username)), {
      timeout: 20_000,
    })
    .toBe(true);
  const user = await findOpenProjectUser(SSO_STORAGE_ADMIN_USER.username);
  if (!user) {
    throw new Error(
      `OpenProject user for ${SSO_STORAGE_ADMIN_USER.username} not found via API after Keycloak login`,
    );
  }
  if (!user.admin) {
    await setUserAdmin(user.id, true);
    logInfo('Elevated SSO storage admin %s (id=%s)', SSO_STORAGE_ADMIN_USER.username, user.id);
  }
}

async function uiLoginOpenProjectAsIntegrationUser(page: Page): Promise<OpenProjectHomePage> {
  const loginPage = new OpenProjectLoginPage(page);
  const homePage = new OpenProjectHomePage(page);

  if (isOauth2Setup()) {
    await ensureOpenProjectLocalUser(OLIVER_OAUTH_USER);
    await ensureNextcloudLocalUser(OLIVER_OAUTH_USER);
    await loginPage.login(OLIVER_OAUTH_USER.username, OLIVER_OAUTH_USER.password);
    await homePage.waitForReady();
    return homePage;
  }

  await loginPage.navigateTo();
  const keycloakLoginPage = await loginPage.clickKeycloakAuthButton();
  await keycloakLoginPage.loginAsUser(ALICE_USER.username, ALICE_USER.password);
  await homePage.waitForReady();
  return homePage;
}

async function uiLoginOpenProjectAsSecondaryUser(page: Page): Promise<OpenProjectHomePage> {
  const user = secondaryIntegrationUser();
  const loginPage = new OpenProjectLoginPage(page);
  const homePage = new OpenProjectHomePage(page);

  if (isOauth2Setup()) {
    await ensureOpenProjectLocalUser(user);
    await ensureNextcloudLocalUser(user);
    await loginPage.login(user.username, user.password);
    await homePage.waitForReady();
    return homePage;
  }

  await loginPage.navigateTo();
  const keycloak = await loginPage.clickKeycloakAuthButton();
  await keycloak.loginAsUser(user.username, user.password);
  await homePage.waitForReady();
  return homePage;
}

function nextcloudOrigin(): string {
  return resolveServiceOrigin(
    process.env.NEXTCLOUD_URL,
    process.env.NEXTCLOUD_HOST,
    testConfig.nextcloud.host,
    'https://nextcloud.test',
  ).replace(/\/$/, '');
}

async function gotoNextcloud(page: Page, redirectPath?: string): Promise<void> {
  const raw = redirectPath?.trim() || '/index.php/apps/files/files';
  const path = raw.startsWith('/') ? raw : `/${raw}`;
  await page.goto(`${nextcloudOrigin()}${path}`, { waitUntil: 'domcontentloaded' });
}

async function probeNextcloudLoggedIn(page: Page, redirectPath?: string): Promise<boolean> {
  await gotoNextcloud(page, redirectPath);
  if (page.url().includes('/login')) {
    return false;
  }
  return new NextcloudDashboardPage(page).isLoggedIn();
}

async function uiLoginNextcloud(
  page: Page,
  user: TestUser,
  options?: { redirectPath?: string },
): Promise<void> {
  const ncLogin = new NextcloudLoginPage(page);
  await ncLogin.login(user.username, user.password, options);
}

/** After OP login, ensure NC cookies land in the same persona storageState. */
async function captureNextcloudIntoContext(
  page: Page,
  user: TestUser,
): Promise<void> {
  if (await probeNextcloudLoggedIn(page)) {
    return;
  }
  await uiLoginNextcloud(page, user, {
    redirectPath: '/index.php/apps/files/files',
  });
}

/** After NC login, ensure OP cookies land in the same persona storageState. */
async function captureOpenProjectIntoContext(
  page: Page,
  user: TestUser,
  loginOp: () => Promise<void>,
): Promise<void> {
  const opLogin = new OpenProjectLoginPage(page);
  await opLogin.navigateTo();
  await opLogin.loginIfPrompted(user.username, user.password, 10000);
  if (await new OpenProjectHomePage(page).isLoggedIn()) {
    return;
  }
  await loginOp();
}

/**
 * Admin session for project-storage specs.
 * oauth2: local OpenProject admin. sso-external: Keycloak `storageadmin` elevated to OP admin.
 * Restores `storage-admin` storageState unless `{ cold: true }`.
 */
export async function loginOpenProjectAsStorageAdmin(
  page: Page,
  options: SessionOptions = {},
): Promise<OpenProjectHomePage> {
  const homePage = new OpenProjectHomePage(page);
  await ensureWithRecovery(page, 'storage-admin', {
    cold: options.cold,
    login: async () => {
      await uiLoginOpenProjectAsStorageAdmin(page);
    },
  });
  // Restore only swaps cookies — land on OP before elevate/ready checks.
  if (!options.cold) {
    await homePage.navigateTo();
    await recoverRestoredOpenProjectSession(page, 'storage-admin', async () => {
      await uiLoginOpenProjectAsStorageAdmin(page);
    });
  }
  await homePage.waitForReady({ dismissOnboarding: false });
  return homePage;
}

/**
 * Ensure Oliver has a Nextcloud↔OpenProject OAuth connection via NC personal settings.
 * Idempotent: skips Connect when Disconnect is already visible.
 * Uses login redirect to personal settings to avoid the dashboard settle.
 */
export async function ensureOliverConnectedViaNextcloudPersonalSettings(
  page: Page,
): Promise<void> {
  if (await isNextcloudUserConnectedToOpenProject(OLIVER_OAUTH_USER)) {
    logInfo('Oliver already connected to OpenProject (OCS probe)');
    return;
  }

  const ncLogin = new NextcloudLoginPage(page);
  const personalSettings = new NextcloudPersonalSettingsPage(page);
  const opLogin = new OpenProjectLoginPage(page);

  await ncLogin.login(OLIVER_OAUTH_USER.username, OLIVER_OAUTH_USER.password, {
    redirectPath: '/index.php/settings/user/openproject',
  });
  await personalSettings.waitForReady();

  if (await personalSettings.isConnected(500)) {
    logInfo('Oliver already connected to OpenProject in Nextcloud personal settings');
    return;
  }

  logInfo('Connecting Oliver to OpenProject via Nextcloud personal settings OAuth');
  await personalSettings.clickConnectToOpenProject(0);
  const hosts = resolveHosts();
  await page.waitForURL(hostUrlPattern(hosts.openproject), { timeout: 20000 });

  const loggedIn = await opLogin.loginIfPrompted(
    OLIVER_OAUTH_USER.username,
    OLIVER_OAUTH_USER.password,
    15000,
  );
  logInfo(`OpenProject login prompted during OAuth: ${loggedIn}`);
  if (page.url().includes('/login')) {
    throw new Error(`Still on OpenProject login after Connect OAuth redirect: ${page.url()}`);
  }

  const authorized = await opLogin.authorizeOAuthApplicationIfPrompted(20000);
  logInfo(`OpenProject OAuth authorize clicked: ${authorized}`);

  await page.waitForURL(hostUrlPattern(hosts.nextcloud, 'settings\\/user\\/openproject'), {
    timeout: 45000,
  });
  await personalSettings.waitForReady();
  await personalSettings.waitForConnected(30000);
  logInfo('Oliver connected to OpenProject');
}

/** When a restored persona lands on /login, invalidate and re-login once. */
async function recoverRestoredOpenProjectSession(
  page: Page,
  persona: Extract<AuthPersona, 'integration' | 'secondary' | 'storage-admin'>,
  uiLogin: () => Promise<void>,
): Promise<void> {
  const onLoginUrl = /\/login(?:\?|$|\/)/.test(page.url());
  const onLoginForm = await new OpenProjectLoginPage(page)
    .getLocator('loginForm')
    .first()
    .isVisible()
    .catch(() => false);
  if (!onLoginUrl && !onLoginForm) {
    return;
  }
  logWarn('[auth-session] restored persona %s landed on login; re-login', persona);
  invalidatePersona(persona);
  await page.context().clearCookies();
  await uiLogin();
  await savePersona(page.context(), persona);
}

/**
 * Log in to OpenProject as the dual-setup integration user for the current SETUP_METHOD.
 * Restores `integration` storageState unless `{ cold: true }`.
 */
export async function loginOpenProjectAsIntegrationUser(
  page: Page,
  options: SessionOptions = {},
): Promise<OpenProjectHomePage> {
  const homePage = new OpenProjectHomePage(page);
  const outcome = await ensureWithRecovery(page, 'integration', {
    cold: options.cold,
    login: async () => {
      await uiLoginOpenProjectAsIntegrationUser(page);
      if (!options.cold) {
        await captureNextcloudIntoContext(page, integrationBrowserUser());
        // storageState save needs both hosts; leave the page on OP for callers.
        await homePage.navigateTo();
        await homePage.waitForReady({ dismissOnboarding: false });
      }
    },
  });
  if (outcome === 'restored') {
    await homePage.navigateTo();
    await recoverRestoredOpenProjectSession(page, 'integration', () =>
      uiLoginOpenProjectAsIntegrationUser(page),
    );
  }
  await homePage.waitForReady({ dismissOnboarding: false });
  return homePage;
}

/**
 * OpenProject session as secondary dual-setup user (Brian / Bob).
 */
export async function loginOpenProjectAsSecondaryUser(
  page: Page,
  options: SessionOptions = {},
): Promise<OpenProjectHomePage> {
  const homePage = new OpenProjectHomePage(page);
  const outcome = await ensureWithRecovery(page, 'secondary', {
    cold: options.cold,
    login: async () => {
      await uiLoginOpenProjectAsSecondaryUser(page);
      if (!options.cold) {
        await captureNextcloudIntoContext(page, secondaryIntegrationUser());
        await homePage.navigateTo();
        await homePage.waitForReady({ dismissOnboarding: false });
      }
    },
  });
  if (outcome === 'restored') {
    await homePage.navigateTo();
    await recoverRestoredOpenProjectSession(page, 'secondary', () =>
      uiLoginOpenProjectAsSecondaryUser(page),
    );
  }
  await homePage.waitForReady({ dismissOnboarding: false });
  return homePage;
}

/**
 * Nextcloud as integration browser user (Alice / Oliver). Prefer over clearCookies + login.
 */
export async function loginNextcloudAsIntegrationUser(
  page: Page,
  options: SessionOptions & { redirectPath?: string } = {},
): Promise<void> {
  const user = integrationBrowserUser();
  const outcome = await ensureWithRecovery(page, 'integration', {
    cold: options.cold,
    login: async () => {
      await uiLoginNextcloud(page, user, { redirectPath: options.redirectPath });
      if (!options.cold) {
        await captureOpenProjectIntoContext(page, user, async () => {
          await uiLoginOpenProjectAsIntegrationUser(page);
        });
      }
    },
  });
  if (outcome === 'restored') {
    await gotoNextcloud(page, options.redirectPath);
  }
}

/**
 * Nextcloud as secondary user (Brian / Bob).
 */
export async function loginNextcloudAsSecondaryUser(
  page: Page,
  options: SessionOptions & { redirectPath?: string } = {},
): Promise<void> {
  const user = secondaryIntegrationUser();
  const outcome = await ensureWithRecovery(page, 'secondary', {
    cold: options.cold,
    login: async () => {
      await uiLoginNextcloud(page, user, { redirectPath: options.redirectPath });
      if (!options.cold) {
        await captureOpenProjectIntoContext(page, user, async () => {
          await uiLoginOpenProjectAsSecondaryUser(page);
        });
      }
    },
  });
  if (outcome === 'restored') {
    await gotoNextcloud(page, options.redirectPath);
  }
}

/**
 * Nextcloud local admin. Restores `nc-admin` unless `{ cold: true }`.
 */
export async function loginNextcloudAsAdmin(
  page: Page,
  options: SessionOptions & { redirectPath?: string } = {},
): Promise<void> {
  const outcome = await ensureWithRecovery(page, 'nc-admin', {
    cold: options.cold,
    login: async () => {
      await uiLoginNextcloud(page, NC_ADMIN_USER, { redirectPath: options.redirectPath });
    },
  });
  if (outcome === 'restored') {
    await gotoNextcloud(page, options.redirectPath);
  }
}

/**
 * Ensure the secondary dual-setup user exists in OpenProject and Nextcloud
 * before membership API calls. SSO Brian is JIT-created via Keycloak on both
 * apps. AMPF still needs the storage RemoteIdentity, which is created when that
 * user opens the Files tab. Leaves no browser session.
 */
export async function ensureSecondaryIntegrationUserProvisioned(
  page: Page,
): Promise<TestUser> {
  const user = secondaryIntegrationUser();
  if (personaFileExists('secondary')) {
    return user;
  }
  if (isOauth2Setup()) {
    await ensureOpenProjectLocalUser(user);
    await ensureNextcloudLocalUser(user);
    return user;
  }

  // JIT via Keycloak on both apps; warm `secondary` storageState for later restores.
  logInfo('Provisioning SSO secondary user %s via Keycloak → OpenProject + Nextcloud', user.username);
  await uiLoginOpenProjectAsSecondaryUser(page);
  await captureNextcloudIntoContext(page, user);
  await savePersona(page.context(), 'secondary');
  await page.context().clearCookies();
  return user;
}

/**
 * Ensure project role without storage file perms exists (view project/WP/file links).
 * OP API cannot create roles — Admin UI when missing. Leaves no browser session.
 */
export async function ensureE2ENoFilesProjectRole(page: Page): Promise<void> {
  const existing = await findOpenProjectRoleByName(E2E_NO_FILES_ROLE);
  if (existing) {
    logInfo('OpenProject role already exists: %s (id=%s)', E2E_NO_FILES_ROLE, existing.id);
    return;
  }

  logInfo('Creating OpenProject role %s via Admin UI', E2E_NO_FILES_ROLE);
  await loginOpenProjectAsStorageAdmin(page);
  const rolesPage = new OpenProjectAdminRolesPage(page);
  await rolesPage.navigateTo();
  await rolesPage.waitForReady();
  if (await rolesPage.hasRoleNamed(E2E_NO_FILES_ROLE)) {
    await page.context().clearCookies();
    return;
  }
  // view_project is public:true in OP — not on the New role form.
  await rolesPage.createProjectRole({
    name: E2E_NO_FILES_ROLE,
    permissions: ['view_work_packages', 'view_file_links'],
  });
  await page.context().clearCookies();
}

/**
 * Trigger AMPF managed-folder sync. Prefers kubectl rails job; when unavailable
 * or cluster exec fails (PullPreview / Docker CI), falls back to
 * Admin → File storages → Sync now. Leaves no browser session after the UI path.
 */
export async function ensureAmpfStorageSynced(page: Page): Promise<void> {
  // Local kubectl against a different cluster (e.g. k3d while targeting PullPreview)
  // raises "No file storage found" — only try rails when hosts look local/cluster.
  const opHost = resolveHosts().openproject;
  const remotePreview = /\.opf\.run|pullpreview/i.test(opHost) || resolveEnvName() === 'pullpreview';
  if (!remotePreview) {
    try {
      if (await runAutomaticallyManagedStorageSync()) {
        return;
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      // Product AMPF Error (NEX-738-class) — do not hide behind UI Sync fallback.
      if (/AMPF sync Error:/i.test(message)) {
        throw error instanceof Error ? error : new Error(message);
      }
      logWarn(
        'AMPF rails sync failed (%s); falling back to Admin UI Sync now',
        message,
      );
    }
  } else {
    logInfo('Remote/PullPreview host — skipping kubectl AMPF sync; using Admin UI Sync now');
  }

  logInfo('Triggering AMPF sync via Admin UI Sync now');
  const homePage = await loginOpenProjectAsStorageAdmin(page);
  await homePage.navigateToAdminStoragesSettings();
  await homePage.waitForAdminStoragesSettingsUrl();
  const adminStorages = new OpenProjectAdminStoragesPage(page);
  await adminStorages.openNextcloudStorage();
  // clickSyncNow waits until health_checked_at updates (job finished). Folder waiters
  // still gate Nextcloud ACL / mount visibility after that.
  await adminStorages.clickSyncNow();
  await page.context().clearCookies();
}

export type PrepareIntegrationUserOptions = {
  /**
   * When true (oauth2), leave an OpenProject browser session as Oliver.
   * Specs that only need NC should omit this — Files-tab OAuth is done by
   * `ensureFilesTabNextcloudConnected` in those that need it.
   */
  openProjectSession?: boolean;
  /**
   * When false, skip AMPF sync + folder wait (specs that never use the project folder).
   * Default true when `setupProjectFolder` is on.
   */
  ampf?: boolean;
};

/**
 * Membership + Demo project Nextcloud storage for the dual-setup user.
 * oauth2: API user/membership, link storage only if missing, NC↔OP connect (API probe
 * or personal-settings UI), OP→NC Files OAuth (remote identity), AMPF product sync + folder
 * visibility. Optional OP Oliver session.
 * sso-external: Alice membership, storage link as OP admin, then Alice login (Alice stays non-admin).
 * Callers must not log in beforehand — oauth2 may start as admin; SSO logs in Alice here.
 */
export async function prepareIntegrationUserForDemoStorage(
  page: Page,
  options: PrepareIntegrationUserOptions = {},
): Promise<{ homePage: OpenProjectHomePage; user: TestUser }> {
  const user = integrationBrowserUser();
  const openProjectSession = options.openProjectSession === true;
  const needAmpf = options.ampf !== false && testConfig.setupProjectFolder;

  if (isOauth2Setup()) {
    await ensureOpenProjectLocalUser(OLIVER_OAUTH_USER);
    await ensureNextcloudLocalUser(OLIVER_OAUTH_USER);
    const demo = await demoProject();
    await ensureUserIsProjectMember(OLIVER_OAUTH_USER.username, demo.identifier, 'Member');

    const storageLinked = await isProjectNextcloudStorageLinked(demo.identifier);
    if (!storageLinked) {
      await loginOpenProjectAsStorageAdmin(page);
      await ensureProjectHasNextcloudStorage(demo.identifier, page);
    } else {
      logInfo('Demo project Nextcloud storage already linked (API); skipping admin UI');
    }

    // NC→OP personal OAuth (API probe short-circuits when already connected).
    // Cold browser: do not write storageState from the OAuth consent context.
    await page.context().clearCookies();
    await ensureOliverConnectedViaNextcloudPersonalSettings(page);

    await waitForNextcloudStorageHealthy(demo.identifier, { requireProjectFolder: needAmpf });
    if (needAmpf) {
      // OP→NC storage OAuth so AMPF has a remote identity (real user path, not ACL inject).
      await loginOpenProjectAsIntegrationUser(page);
      const filesTab = new OpenProjectWorkPackageFilesTab(page);
      await ensureFilesTabNextcloudConnected(
        page,
        filesTab,
        await demoProbeWorkPackageId(),
        OLIVER_OAUTH_USER,
      );
      await page.context().clearCookies();

      // Product AMPF sync only — no test-side ACL grants.
      await ensureAmpfStorageSynced(page);
      await waitForAmpfFolderVisibleToUser(OLIVER_OAUTH_USER, {
        projectFolder: await ampfProjectFolder(),
      });
    }

    if (!openProjectSession) {
      await page.context().clearCookies();
      // Callers that need OP use loginOpenProjectAsIntegrationUser / ensureFilesTab…
      return { homePage: new OpenProjectHomePage(page), user };
    }

    const oliverHome = await loginOpenProjectAsIntegrationUser(page);
    return { homePage: oliverHome, user };
  }

  await ensureAliceIsDemoProjectMember();
  const demo = await demoProject();
  if (!(await isProjectNextcloudStorageLinked(demo.identifier))) {
    await loginOpenProjectAsStorageAdmin(page);
    await ensureProjectHasNextcloudStorage(demo.identifier, page);
    await page.context().clearCookies();
  }
  await waitForNextcloudStorageHealthy(demo.identifier, { requireProjectFolder: needAmpf });
  const homePage = await loginOpenProjectAsIntegrationUser(page);
  return { homePage, user };
}

/**
 * Click Files-tab "Nextcloud login" and return the page that shows the OAuth flow
 * (popup when opened, otherwise the same tab).
 */
export async function openNextcloudOAuthFromFilesTab(
  page: Page,
  filesTab: OpenProjectWorkPackageFilesTab,
): Promise<Page> {
  const hosts = resolveHosts();
  const ncHostPattern = hostUrlPattern(hosts.nextcloud);
  const popupPromise = page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null);
  await filesTab.clickNextcloudLogin();
  const popup = await popupPromise;
  const oauthPage = popup ?? page;

  if (popup) {
    await popup.waitForLoadState('domcontentloaded').catch(() => undefined);
  } else {
    await page.waitForURL(ncHostPattern, { timeout: 20000 });
  }

  return oauthPage;
}

/**
 * Complete Nextcloud storage OAuth (login → Grant → OP Authorize) and return to Files tab.
 */
export async function grantNextcloudOAuthFromFilesTab(
  page: Page,
  oauthPage: Page,
  filesTab: OpenProjectWorkPackageFilesTab,
  workPackageId: number,
  user: TestUser = integrationBrowserUser(),
): Promise<void> {
  const hosts = resolveHosts();
  const opHostPattern = hostUrlPattern(hosts.openproject);
  const isPopup = oauthPage !== page;

  const ncLogin = new NextcloudLoginPage(oauthPage);
  // NC storage OAuth: interstitial "Log in" → credentials → Grant access.
  const interstitial = await ncLogin.clickOAuthConnectLoginIfPrompted(10000);
  logInfo('Nextcloud OAuth interstitial Log in clicked: %s', interstitial);
  const loggedIn = await ncLogin.loginIfPrompted(user.username, user.password, 15000);
  logInfo('Nextcloud login form submitted: %s', loggedIn);
  // Fresh NC users show first-run wizard over the OAuth consent screen.
  if (loggedIn) {
    const dismissed = await ncLogin.dismissPostLoginOverlaysIfPresent(7000);
    logInfo('Nextcloud post-login overlays dismissed: %s', dismissed);
  }
  const granted = await ncLogin.grantAccessIfPrompted(20000);
  logInfo('Nextcloud Grant access clicked: %s', granted);

  const opLogin = new OpenProjectLoginPage(oauthPage);
  // After NC grant, OP asks to Authorize Nextcloud API access (same tab or popup).
  if (isPopup) {
    await Promise.race([
      oauthPage.waitForURL(opHostPattern, { timeout: 45000 }),
      oauthPage.waitForEvent('close', { timeout: 45000 }).then(() => null),
    ]).catch(() => null);
    if (!oauthPage.isClosed()) {
      const authorized = await opLogin.authorizeOAuthApplicationIfPrompted(20000);
      logInfo('OpenProject storage OAuth authorize clicked: %s', authorized);
      await oauthPage.waitForEvent('close', { timeout: 30000 }).catch(() => undefined);
    }
  } else {
    await page.waitForURL(opHostPattern, { timeout: 45000 });
    const authorized = await opLogin.authorizeOAuthApplicationIfPrompted(20000);
    logInfo('OpenProject storage OAuth authorize clicked: %s', authorized);
  }

  await filesTab.navigateToDemoProjectWorkPackageFiles(workPackageId);
  if (!filesTab.isOnDemoProjectWorkPackageFilesUrl()) {
    await filesTab.openWorkPackageFilesTab(20000);
  }

  // OAuth helpers used to return silently while Files still showed "Nextcloud login".
  const loginStillVisible = await filesTab
    .getNextcloudLoginButtonLocator()
    .isVisible()
    .catch(() => false);
  if (loginStillVisible) {
    throw new Error(
      'Files tab still shows Nextcloud login after storage OAuth; Grant/Authorize likely did not complete',
    );
  }
}

/**
 * Ensure the WP Files tab Nextcloud section is connected for the current user.
 * On oauth2 (and first SSO connect), completes the OP→NC storage OAuth login prompt:
 * Nextcloud login → Grant access → OpenProject Authorize.
 * Do not treat the generic Attachments dropzone as Nextcloud-connected.
 */
export async function ensureFilesTabNextcloudConnected(
  page: Page,
  filesTab: OpenProjectWorkPackageFilesTab,
  workPackageId: number,
  user: TestUser = integrationBrowserUser(),
): Promise<void> {
  await filesTab.navigateToDemoProjectWorkPackageFiles(workPackageId);
  // After NC-only browser steps, OP session is often gone — log in if redirected.
  const opLogin = new OpenProjectLoginPage(page);
  if (await opLogin.loginIfPrompted(user.username, user.password, 5000)) {
    await filesTab.navigateToDemoProjectWorkPackageFiles(workPackageId);
  }
  // OP 18 often keeps /work_packages/:id (Activity) even after a /files goto — open the Files tab.
  if (!filesTab.isOnDemoProjectWorkPackageFilesUrl()) {
    await filesTab.openWorkPackageFilesTab(20000);
  }

  const loginBtn = filesTab.getNextcloudLoginButtonLocator();
  const linkExisting = filesTab.getLocator('linkExistingFilesButton').first();
  const noConnection = filesTab.getLocator('filesTabNoConnectionError').first();

  // Files Nextcloud section loads async after the URL is ready — poll either outcome.
  // After NC app toggle, UI can briefly show "No Nextcloud connection": one reload, then fail.
  let state: 'login' | 'connected' | 'no-connection' | null = null;
  let reloaded = false;
  await expect
    .poll(
      async () => {
        if (await linkExisting.isVisible().catch(() => false)) {
          state = 'connected';
          return true;
        }
        if (await loginBtn.isVisible().catch(() => false)) {
          state = 'login';
          return true;
        }
        if (await noConnection.isVisible().catch(() => false)) {
          if (reloaded) {
            state = 'no-connection';
            return true;
          }
          reloaded = true;
          logWarn('Files tab shows No Nextcloud connection; reloading once');
          await filesTab.navigateToDemoProjectWorkPackageFiles(workPackageId);
          if (!filesTab.isOnDemoProjectWorkPackageFilesUrl()) {
            await filesTab.openWorkPackageFilesTab(20000);
          }
        }
        return false;
      },
      { timeout: 60_000 },
    )
    .toBe(true);

  if (state === 'no-connection') {
    throw new Error('Files tab still shows "No Nextcloud connection" after one reload');
  }

  if (state === 'login') {
    logInfo('Files tab shows Nextcloud login; completing storage OAuth as %s', user.username);
    const oauthPage = await openNextcloudOAuthFromFilesTab(page, filesTab);
    await grantNextcloudOAuthFromFilesTab(page, oauthPage, filesTab, workPackageId, user);
  }

  // Prefer the link-existing control (Nextcloud-specific) over generic attachment dropzone.
  await linkExisting.waitFor({ state: 'visible', timeout: 30000 });
  await filesTab.waitForNextcloudFilesSectionConnected(workPackageId);
}

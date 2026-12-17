import { Page } from '@playwright/test';
import { BasePage } from '../base/BasePage';
import { testConfig } from '../../utils/config';
import { resolveProjectIdentifier } from '../../utils/openproject-api';
import { escapeForRegex, resolveHostname, resolveServiceNavigationUrl, resolveServiceOrigin } from '../../utils/url-helpers';

const openProjectHost =
  resolveHostname(process.env.OPENPROJECT_URL) ||
  resolveHostname(process.env.OPENPROJECT_HOST) ||
  resolveHostname(testConfig.openproject.host) ||
  'openproject.test';
const openProjectHostPattern = new RegExp(`.*${escapeForRegex(openProjectHost)}.*`);

export abstract class OpenProjectBasePage extends BasePage {
  constructor(page: Page) {
    super(page, 'openproject.json');
  }

  protected getUrlEnvVar(): string {
    return 'OPENPROJECT_URL';
  }

  protected resolveNavigationUrl(): string {
    return resolveServiceNavigationUrl(
      process.env.OPENPROJECT_URL,
      process.env.OPENPROJECT_HOST,
      testConfig.openproject.host,
      this.locators.url,
    );
  }

  protected get baseUrl(): string {
    return resolveServiceOrigin(
      process.env.OPENPROJECT_URL,
      process.env.OPENPROJECT_HOST,
      testConfig.openproject.host,
      this.locators.url,
    );
  }

  // URL path constants — demo slug is case-insensitive (demo-project | DEMO | demo).
  static readonly URL_PATHS = {
    OPENPROJECT_DOMAIN: openProjectHostPattern,
    DEMO_PROJECT: /.*\/projects\/(?:demo-project|DEMO|demo)(?:\/|$|\?|#).*/i,
    DEMO_PROJECT_SETTINGS_GENERAL: /.*\/projects\/(?:demo-project|DEMO|demo)\/settings\/general.*/i,
    DEMO_PROJECT_STORAGES_EXTERNAL:
      /.*\/projects\/(?:demo-project|DEMO|demo)\/settings\/project_storages\/external_file_storages.*/i,
    DEMO_PROJECT_STORAGES_NEW: /.*\/projects\/(?:demo-project|DEMO|demo)\/settings\/project_storages\/new.*/i,
    // OP 18.1+ may use semantic WP refs (DEMO-17) as well as numeric ids.
    DEMO_PROJECT_WORK_PACKAGE:
      /.*\/projects\/(?:demo-project|DEMO|demo)\/work_packages\/(?:\d+|[A-Za-z][\w-]*-\d+)(?!\/files).*/i,
    DEMO_PROJECT_WORK_PACKAGE_FILES:
      /.*\/projects\/(?:demo-project|DEMO|demo)\/work_packages\/(?:\d+|[A-Za-z][\w-]*-\d+)\/files.*/i,
    ADMIN_SETTINGS_STORAGES: /.*\/admin\/settings\/storages\/?$/,
    ADMIN_STORAGE_PROJECTS: /.*\/admin\/settings\/storages\/\d+\/project_storages\/?(?:\?.*)?$/,
    ADMIN_STORAGE_PROJECTS_NEW: /.*\/admin\/settings\/storages\/\d+\/project_storages\/new\/?(?:\?.*)?$/,
  } as const;

  // Full URL paths (for navigation)
  static readonly URLS = {
    ADMIN_SETTINGS_STORAGES: '/admin/settings/storages',
  } as const;

  /**
   * Wait for URL to match OpenProject domain pattern
   */
  async waitForOpenProjectUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.OPENPROJECT_DOMAIN, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Wait for URL to match demo project pattern
   */
  async waitForDemoProjectUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Wait for URL to match demo project settings general pattern
   */
  async waitForDemoProjectSettingsGeneralUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_SETTINGS_GENERAL, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Wait for URL to match demo project storages external pattern
   */
  async waitForDemoProjectStoragesExternalUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_STORAGES_EXTERNAL, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Wait for URL to match demo project storages new pattern
   */
  async waitForDemoProjectStoragesNewUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_STORAGES_NEW, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Navigate to demo project external file storages page
   */
  async navigateToDemoProjectStoragesExternal(): Promise<void> {
    await this.navigateToProjectStoragesExternal('demo-project');
  }

  /**
   * Navigate to demo project work package details page
   */
  async navigateToDemoProjectWorkPackage(workPackageId: number): Promise<void> {
    const identifier = await resolveProjectIdentifier('demo-project');
    const url = `${this.baseUrl}/projects/${identifier}/work_packages/${workPackageId}`;
    await this.page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
  }

  /**
   * Wait for demo project work package details URL (not the Files tab)
   */
  async waitForDemoProjectWorkPackageUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_WORK_PACKAGE, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /**
   * Navigate to demo project work package files page.
   * OP 18 may redirect `/work_packages/:id/files` to the WP details shell — callers
   * should open the Files tab via UI when the URL does not stick.
   */
  async navigateToDemoProjectWorkPackageFiles(workPackageId: number): Promise<void> {
    const identifier = await resolveProjectIdentifier('demo-project');
    const url = `${this.baseUrl}/projects/${identifier}/work_packages/${workPackageId}/files`;
    await this.page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
  }

  /**
   * Wait for demo project work package files URL (`.../work_packages/:id/files`).
   */
  async waitForDemoProjectWorkPackageFilesUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_WORK_PACKAGE_FILES, {
      timeout,
      waitUntil: 'domcontentloaded',
    });
  }

  /** True when the current URL is the dedicated WP Files route. */
  isOnDemoProjectWorkPackageFilesUrl(): boolean {
    return OpenProjectBasePage.URL_PATHS.DEMO_PROJECT_WORK_PACKAGE_FILES.test(this.page.url());
  }

  /**
   * Navigate to admin storage settings page
   */
  async navigateToAdminStoragesSettings(): Promise<void> {
    const url = `${this.baseUrl}${OpenProjectBasePage.URLS.ADMIN_SETTINGS_STORAGES}`;
    await this.page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
  }

  /**
   * Wait for admin storage pages
   */
  async waitForAdminStoragesSettingsUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.ADMIN_SETTINGS_STORAGES, { timeout });
  }

  async waitForAdminStorageProjectsUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.ADMIN_STORAGE_PROJECTS, { timeout });
  }

  async waitForAdminStorageProjectsNewUrl(timeout: number = 15000): Promise<void> {
    await this.page.waitForURL(OpenProjectBasePage.URL_PATHS.ADMIN_STORAGE_PROJECTS_NEW, { timeout });
  }

  /**
   * Navigate to a project's external file storages page
   */
  async navigateToProjectStoragesExternal(projectIdentifier: string, timeout: number = 15000): Promise<void> {
    const identifier = await resolveProjectIdentifier(projectIdentifier);
    const url = `${this.baseUrl}/projects/${identifier}/settings/project_storages/external_file_storages`;
    await this.page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout,
    });
  }
}


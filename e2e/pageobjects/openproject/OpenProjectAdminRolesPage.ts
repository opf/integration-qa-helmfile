import { Page, expect } from '@playwright/test';
import { OpenProjectBasePage } from './OpenProjectBasePage';
import { logInfo } from '../../utils/logger';

/** Administration → Users and permissions → Roles and permissions. */
export class OpenProjectAdminRolesPage extends OpenProjectBasePage {
  constructor(page: Page) {
    super(page);
  }

  async navigateTo(): Promise<void> {
    await this.page.goto(`${this.baseUrl}/admin/roles`, { waitUntil: 'domcontentloaded' });
  }

  async waitForReady(): Promise<void> {
    await this.page.waitForURL(/\/admin\/roles\/?(?:\?|$)/, { timeout: 20000 });
    // OP 18 Primer page header text varies; the New role link is stable.
    await this.getLocator('adminRolesNewLink').first().waitFor({ state: 'visible', timeout: 20000 });
  }

  async hasRoleNamed(roleName: string): Promise<boolean> {
    const link = this.page.getByRole('link', { name: roleName, exact: true }).first();
    return link.isVisible({ timeout: 3000 }).catch(() => false);
  }

  /**
   * Create a project role via Admin UI.
   * Do not pass public permissions (e.g. view_project) — OP does not render them as checkboxes.
   */
  async createProjectRole(options: {
    name: string;
    permissions: Array<'view_work_packages' | 'view_file_links'>;
  }): Promise<void> {
    const newLink = this.getLocator('adminRolesNewLink').first();
    await newLink.click();
    await this.page.waitForURL(/\/admin\/roles\/new/, { timeout: 15000 });

    await this.getLocator('adminRoleNameInput').first().fill(options.name);

    const permissionLocators = {
      view_work_packages: 'adminRolePermissionViewWorkPackages',
      view_file_links: 'adminRolePermissionViewFileLinks',
    } as const;

    for (const permission of options.permissions) {
      await this.checkPermissionCheckbox(permissionLocators[permission]);
    }

    await this.getLocator('adminRoleCreateButton').first().click();
    await this.page.waitForURL(/\/admin\/roles\/?(?:\?|$)/, { timeout: 20000 });
    await expect(this.page.getByRole('link', { name: options.name, exact: true }).first()).toBeVisible({
      timeout: 15000,
    });
    logInfo('Created OpenProject project role %s', options.name);
  }

  /** Expand collapsed Primer sections until the permission checkbox is visible, then check it. */
  private async checkPermissionCheckbox(locatorKey: string): Promise<void> {
    const box = this.getLocator(locatorKey).first();
    await box.waitFor({ state: 'attached', timeout: 15000 });
    if (!(await box.isVisible())) {
      const collapsed = this.page.locator('button[aria-expanded="false"]');
      const n = await collapsed.count();
      for (let i = 0; i < n; i++) {
        if (await box.isVisible()) break;
        await collapsed.nth(i).click();
      }
    }
    await box.scrollIntoViewIfNeeded();
    if (!(await box.isChecked())) {
      await box.check();
    }
  }
}

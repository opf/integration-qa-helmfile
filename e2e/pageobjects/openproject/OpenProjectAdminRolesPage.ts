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
    await this.page.waitForURL(/\/admin\/roles/, { timeout: 20000 });
    // OP 18 Primer page header text varies; the New role link is stable.
    await this.getLocator('adminRolesNewLink').first().waitFor({ state: 'visible', timeout: 20000 });
  }

  async hasRoleNamed(roleName: string): Promise<boolean> {
    const link = this.page.getByRole('link', { name: roleName, exact: true }).first();
    return link.isVisible({ timeout: 3000 }).catch(() => false);
  }

  async createProjectRole(options: {
    name: string;
    permissions: Array<'view_project' | 'view_work_packages' | 'view_file_links'>;
  }): Promise<void> {
    const newLink = this.getLocator('adminRolesNewLink').first();
    await newLink.click();
    await this.page.waitForURL(/\/admin\/roles\/new/, { timeout: 15000 });

    await this.getLocator('adminRoleNameInput').first().fill(options.name);

    const permissionLocators = {
      view_project: 'adminRolePermissionViewProject',
      view_work_packages: 'adminRolePermissionViewWorkPackages',
      view_file_links: 'adminRolePermissionViewFileLinks',
    } as const;

    for (const permission of options.permissions) {
      const box = this.getLocator(permissionLocators[permission]).first();
      await box.waitFor({ state: 'attached', timeout: 10000 });
      if (!(await box.isChecked())) {
        await box.check();
      }
    }

    await this.getLocator('adminRoleCreateButton').first().click();
    await this.page.waitForURL(/\/admin\/roles(?:\?|$)/, { timeout: 20000 });
    await expect(this.page.getByRole('link', { name: options.name, exact: true }).first()).toBeVisible({
      timeout: 15000,
    });
    logInfo('Created OpenProject project role %s', options.name);
  }
}

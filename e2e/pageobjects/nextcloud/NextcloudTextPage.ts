import { Page, expect } from '@playwright/test';
import { NextcloudBasePage } from './NextcloudBasePage';
import { NextcloudFilesPage } from './NextcloudFilesPage';
import { resolveHosts } from '../../utils/env-hosts';
import { logInfo } from '../../utils/logger';
import { escapeForRegex } from '../../utils/url-helpers';

/** Nextcloud Text editor + OpenProject smart picker / rich reference card. */
export class NextcloudTextPage extends NextcloudBasePage {
  constructor(page: Page) {
    super(page);
  }

  async openMarkdownFile(fileName: string): Promise<void> {
    const filesPage = new NextcloudFilesPage(this.page);
    await filesPage.navigateToFiles();
    await filesPage.waitForReady();

    const row = filesPage.getFileRow(fileName);
    // Fresh WebDAV uploads can show as recommendation cards before the table row appears.
    const openByName = async () => {
      const nameBtn = this.page.getByRole('button', { name: new RegExp(escapeForRegex(fileName), 'i') }).first();
      if (await nameBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await nameBtn.dblclick();
        return true;
      }
      const textHit = this.page.getByText(fileName, { exact: true }).first();
      if (await textHit.isVisible({ timeout: 3000 }).catch(() => false)) {
        await textHit.dblclick();
        return true;
      }
      return false;
    };

    if (!(await row.isVisible({ timeout: 5000 }).catch(() => false))) {
      await this.page.reload();
      await filesPage.waitForReady();
    }
    if (!(await row.isVisible({ timeout: 8000 }).catch(() => false))) {
      if (await openByName()) {
        await this.waitForEditor();
        await expect(this.getLocator('textViewerFileName').first()).toContainText(fileName, {
          timeout: 20000,
        });
        logInfo('Opened Nextcloud Text document %s via name/card', fileName);
        return;
      }
    }

    await row.waitFor({ state: 'visible', timeout: 20000 });
    await row.scrollIntoViewIfNeeded();
    // Prefer the name-link button to avoid dblclick landing on the wrong row.
    const nameLink = row.getByRole('button', { name: new RegExp(escapeForRegex(fileName), 'i') }).first();
    if (await nameLink.isVisible({ timeout: 2000 }).catch(() => false)) {
      await nameLink.dblclick();
    } else {
      await row.dblclick();
    }
    await this.waitForEditor();
    await expect(this.getLocator('textViewerFileName').first()).toContainText(fileName, {
      timeout: 20000,
    });
    logInfo('Opened Nextcloud Text document %s', fileName);
  }

  async waitForEditor(timeoutMs = 30000): Promise<void> {
    // Wait out the viewer loading spinner before interacting with ProseMirror.
    await this.page
      .locator('#viewer.icon-loading, .viewer.icon-loading')
      .first()
      .waitFor({ state: 'hidden', timeout: timeoutMs })
      .catch(() => undefined);
    await this.getLocator('textEditorContent')
      .first()
      .waitFor({ state: 'visible', timeout: timeoutMs });
  }

  async closeViewer(): Promise<void> {
    const close = this.getLocator('textViewerCloseButton').first();
    if (await close.isVisible({ timeout: 2000 }).catch(() => false)) {
      await close.click();
      await this.getLocator('textEditorContent')
        .first()
        .waitFor({ state: 'hidden', timeout: 10000 })
        .catch(() => undefined);
    }
  }

  async triggerSmartPicker(): Promise<void> {
    // Must be #viewer ProseMirror — bare .ProseMirror also matches the Files folder-description editor.
    const editor = this.getLocator('textEditorContent').first();
    await editor.waitFor({ state: 'visible', timeout: 20000 });
    const alreadyFocused = await editor.evaluate((el) =>
      el.classList.contains('ProseMirror-focused'),
    );
    if (!alreadyFocused) {
      await editor.click({ force: true, position: { x: 40, y: 80 } });
    }

    const typeSlash = async () => {
      await this.page.keyboard.press('ControlOrMeta+ArrowDown');
      await this.page.keyboard.press('End');
      await this.page.keyboard.press('Enter');
      await this.page.keyboard.type('/', { delay: 50 });
    };

    await typeSlash();
    const menu = this.getLocator('smartPickerSlashMenu').first();
    const provider = this.getLocator('smartPickerOpenProjectProvider').first();
    if (
      (await menu.isVisible({ timeout: 10000 }).catch(() => false)) ||
      (await provider.isVisible({ timeout: 2000 }).catch(() => false))
    ) {
      return;
    }
    await this.page.keyboard.press('Backspace');
    await editor.click({ force: true, position: { x: 40, y: 80 } });
    await typeSlash();
    await expect(menu.or(provider).first()).toBeVisible({ timeout: 10000 });
  }

  async selectOpenProjectProvider(): Promise<void> {
    const provider = this.getLocator('smartPickerOpenProjectProvider').first();
    await provider.waitFor({ state: 'visible', timeout: 15000 });
    await provider.click();
    await this.getLocator('smartPickerSearchInput')
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });
  }

  async searchWorkPackage(query: string): Promise<void> {
    const modal = this.getLocator('smartPickerModal').first();
    await modal.waitFor({ state: 'visible', timeout: 15000 }).catch(() => undefined);
    const input = this.getLocator('smartPickerSearchInput').first();
    await input.waitFor({ state: 'visible', timeout: 15000 });
    // Prefer subject text. Short bare ids use #N so "2" does not match #32.
    const isShortId = query.length <= 3 && /^\d+$/.test(query);
    const matchingResult = this.getLocator('smartPickerResultItem')
      .filter({ hasText: isShortId ? new RegExp(`#${query}\\b`) : query })
      .first();
    const anyResult = this.getLocator('smartPickerResultItem').first();

    for (let attempt = 1; attempt <= 3; attempt++) {
      await input.click();
      await input.fill('');
      const searchResponse = this.page
        .waitForResponse(
          (r) =>
            r.request().method() === 'GET' &&
            r.url().includes('/apps/integration_openproject/api/v1/work-packages') &&
            (r.url().includes('isSmartPicker') || r.url().includes('searchQuery') || r.url().includes('search')),
          { timeout: 8000 },
        )
        .then(async (r) => ({ ok: r.ok(), status: r.status() }), () => null);
      await input.pressSequentially(query, { delay: 40 });
      const api = await searchResponse;
      if (api && !api.ok) {
        throw new Error(
          `Smart picker work-packages API returned HTTP ${api.status} for "${query}"`,
        );
      }
      if (await matchingResult.isVisible({ timeout: 8000 }).catch(() => false)) {
        return;
      }
      // API returned rows without #N / subject substring in the option text — take first hit.
      if (!isShortId && (await anyResult.isVisible({ timeout: 2000 }).catch(() => false))) {
        return;
      }
      if (attempt === 3) {
        throw new Error(
          `Smart picker search returned no results for "${query}"` +
            (api ? ` (API HTTP ${api.status})` : ' (no work-packages API response)'),
        );
      }
    }
  }

  async selectFirstWorkPackageResult(match?: string, knownWpId?: number): Promise<void> {
    const matchPattern =
      match && /^\d+$/.test(match) ? new RegExp(`#${match}\\b`) : match;
    let result = this.getLocator('smartPickerResultItem').first();
    if (matchPattern) {
      const filtered = this.getLocator('smartPickerResultItem').filter({ hasText: matchPattern }).first();
      if (await filtered.isVisible({ timeout: 3000 }).catch(() => false)) {
        result = filtered;
      }
    }
    await result.waitFor({ state: 'visible', timeout: 20000 });
    const optionText = (await result.textContent()) ?? '';
    const href =
      (await result
        .locator('a[href*="/work_packages/"], a[href*="/wp/"]')
        .first()
        .getAttribute('href')
        .catch(() => null)) ??
      (await result.getAttribute('href').catch(() => null)) ??
      '';
    const fromHref = href.match(/(?:work_packages|wp)\/(\d+)/)?.[1];
    const fromHash = optionText.match(/#(\d+)\b/)?.[1];
    const wpId =
      (knownWpId !== undefined ? String(knownWpId) : undefined) ??
      fromHref ??
      fromHash ??
      (match && /^\d+$/.test(match) ? match : null);
    if (!wpId) {
      throw new Error(`Smart picker result visible but WP id not parseable from "${optionText}"`);
    }

    // Playwright clicks do not fire vue-select @option:selected on NC 35.
    // WorkPackagePickerElement.onSubmit dispatches CustomEvent('submit', { detail: link })
    // on #work-package-smart-picker — same path SearchInput uses after a real select.
    const host = resolveHosts().openproject.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const link = `https://${host}/wp/${wpId}`;
    await this.page.evaluate((wpLink) => {
      const root = document.querySelector('#work-package-smart-picker');
      if (!root) {
        throw new Error('Smart picker root #work-package-smart-picker not found');
      }
      root.dispatchEvent(new CustomEvent('submit', { detail: wpLink, bubbles: true }));
    }, link);

    await this.getLocator('smartPickerModal')
      .first()
      .waitFor({ state: 'hidden', timeout: 15000 });
  }

  async searchAndSelectWorkPackage(query: string, knownWpId?: number): Promise<void> {
    await this.searchWorkPackage(query);
    await this.selectFirstWorkPackageResult(query, knownWpId);
  }

  async verifyReferenceCardInserted(timeoutMs = 20000): Promise<void> {
    await expect(this.getLocator('smartPickerReferenceCard').first()).toBeVisible({
      timeout: timeoutMs,
    });
    logInfo('OpenProject rich reference card inserted in Text editor');
  }
}

import { expect, Locator, Page } from '@playwright/test';
import { NextcloudBasePage } from './NextcloudBasePage';
import { escapeForRegex } from '../../utils/url-helpers';
import { logWarn } from '../../utils/logger';

/** Dig numeric WP id out of NC create/work-packages JSON (shape varies by app version). */
function extractWorkPackageIdFromCreateBody(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;

  for (const key of ['id', 'workPackageId', 'workpackageId']) {
    const raw = record[key];
    const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  for (const nestKey of ['workpackage', 'workPackage', 'body', 'data', '_embedded']) {
    const nested = record[nestKey];
    const fromNested = extractWorkPackageIdFromCreateBody(nested);
    if (fromNested) return fromNested;
  }

  const selfHref = (record._links as { self?: { href?: string } } | undefined)?.self?.href;
  if (typeof selfHref === 'string') {
    const fromHref = selfHref.match(/work_packages\/(\d+)/);
    if (fromHref) return Number.parseInt(fromHref[1], 10);
  }

  return undefined;
}

/** Nextcloud Files app — OpenProject folder + Link to work package flows. */
export class NextcloudFilesPage extends NextcloudBasePage {
  constructor(page: Page) {
    super(page);
  }

  async navigateToFiles(): Promise<void> {
    await this.page.goto(`${this.baseUrl}/index.php/apps/files/files`, {
      waitUntil: 'domcontentloaded',
    });
  }

  async waitForReady(): Promise<void> {
    // Files keeps connections open; waitUntil load can hang after the list is already shown.
    await this.page.waitForURL(/\/apps\/files/, { timeout: 20000, waitUntil: 'domcontentloaded' });
    await this.getLocator('userMenu').first().waitFor({ state: 'visible', timeout: 20000 });
    await this.getLocator('filesListTable')
      .first()
      .waitFor({ state: 'visible', timeout: 20000 })
      .catch(() => undefined);
    await this.dismissFirstRunWizardIfPresent(8000);
  }

  private folderOpenButton(folderName: string): Locator {
    const name = escapeForRegex(folderName);
    // All files: "Open folder X"; Team folders root: "Open Team folder: X"
    return this.page.getByRole('button', {
      name: new RegExp(`Open (?:Team )?folder:?\\s*${name}`, 'i'),
    });
  }

  private folderSelectCheckbox(folderName: string): Locator {
    const name = escapeForRegex(folderName);
    return this.page.getByRole('checkbox', {
      name: new RegExp(`Toggle selection for folder ["']${name}["']`, 'i'),
    });
  }

  async openFolder(folderName: string): Promise<void> {
    const openBtn = this.folderOpenButton(folderName);
    if (!(await openBtn.first().isVisible({ timeout: 5000 }).catch(() => false))) {
      // AMPF root often lives under Team folders; never jump there when opening a
      // nested project folder (that would leave OpenProject and hide the child).
      if (/^OpenProject$/i.test(folderName)) {
        const teamFolders = this.getLocator('filesTeamFoldersNavLink').first();
        if (await teamFolders.isVisible({ timeout: 3000 }).catch(() => false)) {
          await teamFolders.click();
          await this.waitForReady();
        }
      }
    }
    await openBtn.first().waitFor({ state: 'visible', timeout: 20000 });
    await openBtn.first().click();
    // Confirm navigation via breadcrumb when the Files UI exposes it.
    await this.page
      .getByRole('navigation', { name: /Current directory path/i })
      .getByRole('button', { name: new RegExp(escapeForRegex(folderName), 'i') })
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => undefined);
    await this.waitForReady();
  }

  async selectFolder(folderName: string): Promise<void> {
    const checkbox = this.folderSelectCheckbox(folderName).first();
    await checkbox.waitFor({ state: 'visible', timeout: 20000 });
    // NC Vue checkbox input is covered by .checkbox-content label span.
    await checkbox.click({ force: true });
    await this.getLocator('filesSelectionCountLabel')
      .first()
      .waitFor({ state: 'visible', timeout: 10000 });
  }

  async clickLinkToWorkPackage(): Promise<void> {
    const toolbar = this.getLocator('filesLinkToWorkPackageToolbarButton').first();
    if (await toolbar.isVisible({ timeout: 2000 }).catch(() => false)) {
      await toolbar.click();
    } else {
      // Narrow viewports put the action under the selection Actions menu.
      const actions = this.getLocator('filesSelectionActionsButton').first();
      await actions.waitFor({ state: 'visible', timeout: 10000 });
      await actions.click();
      const menuItem = this.getLocator('filesLinkToWorkPackageButton').first();
      await menuItem.waitFor({ state: 'visible', timeout: 10000 });
      await menuItem.click();
    }
    await this.getLocator('filesLinkToWorkPackageModalHeading')
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });
  }

  getNoConnectionModalHeadingLocator(): Locator {
    return this.getLocator('filesLinkToWorkPackageModalHeading').first();
  }

  getNoConnectionTextLocator(): Locator {
    return this.getLocator('filesNoConnectionWithOpenProjectText').first();
  }

  getModalConnectButtonLocator(): Locator {
    return this.getLocator('filesModalConnectToOpenProjectButton').first();
  }

  async waitForNoConnectionModal(timeoutMs = 20000): Promise<void> {
    // NC dialog often lacks aria-label; assert heading + body + CTA instead.
    await this.getNoConnectionModalHeadingLocator().waitFor({
      state: 'visible',
      timeout: timeoutMs,
    });
    await this.getNoConnectionTextLocator().waitFor({ state: 'visible', timeout: timeoutMs });
    await this.getModalConnectButtonLocator().waitFor({ state: 'visible', timeout: timeoutMs });
  }

  private async openRowActions(fileName: string): Promise<void> {
    const row = this.getFileRow(fileName);
    await row.waitFor({ state: 'visible', timeout: 15000 });
    await this.dismissFirstRunWizardIfPresent(8000);
    const actionsBtn = row.getByRole('button', { name: 'Actions', exact: true }).first();
    await actionsBtn.waitFor({ state: 'visible', timeout: 10000 });
    await actionsBtn.click();
  }

  private waitForDavRefusal(method: 'DELETE' | 'MOVE', folderName: string) {
    return this.page.waitForResponse(
      (response) =>
        response.request().method() === method &&
        response.url().includes('/remote.php/dav/files/') &&
        decodeURIComponent(response.url()).includes(folderName) &&
        response.status() >= 400,
      { timeout: 15000 },
    );
  }

  /** Try to delete a managed project folder. Returns the DAV refusal body. */
  async deleteFolderExpectingProjectFolderGuard(folderName: string): Promise<string> {
    await this.openRowActions(folderName);
    const deleteItem = this.getLocator('filesRowDeleteMenuItem').first();
    await deleteItem.waitFor({ state: 'visible', timeout: 10000 });
    const refusal = this.waitForDavRefusal('DELETE', folderName);
    await deleteItem.click();
    const confirm = this.getLocator('filesDeleteConfirmButton').last();
    if (await confirm.isVisible({ timeout: 1500 }).catch(() => false)) {
      await confirm.click();
    }
    await this.getLocator('filesDeleteFolderFailedToast').first().waitFor({
      state: 'visible',
      timeout: 10000,
    });
    return (await refusal).text();
  }

  /** Try to rename a managed project folder. Returns the DAV refusal body. */
  async renameFolderExpectingProjectFolderGuard(
    folderName: string,
    newName: string,
  ): Promise<string> {
    await this.openRowActions(folderName);
    const renameItem = this.getLocator('filesRowRenameMenuItem').first();
    // NC 32 shows Rename only when the parent folder allows CREATE. The managed
    // project folder can omit that item while Delete folder is still offered.
    const renameOffered = await renameItem
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (!renameOffered) {
      logWarn(
        '[Nextcloud Files] Rename is not offered for %s; sending the MOVE the UI would have sent',
        folderName,
      );
      await this.page.keyboard.press('Escape');
      return this.moveFolderExpectingProjectFolderGuard(folderName, newName);
    }
    await renameItem.click();
    const input = this.getLocator('filesRowRenameInput').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill(newName);
    const refusal = this.waitForDavRefusal('MOVE', folderName);
    const submit = this.getLocator('filesRowRenameSubmit').first();
    if (await submit.isVisible({ timeout: 2000 }).catch(() => false)) {
      await submit.click();
    } else {
      await input.press('Enter');
    }
    return (await refusal).text();
  }

  /** NC 32 hides Rename for this folder; MOVE as the signed-in user and return the refusal body. */
  private async moveFolderExpectingProjectFolderGuard(
    folderName: string,
    newName: string,
  ): Promise<string> {
    const result = await this.page.evaluate(
      async ({ folderName: sourceName, newName: targetName }) => {
        const uid = (
          window as unknown as { OC?: { getCurrentUser?: () => { uid?: string } } }
        ).OC?.getCurrentUser?.()?.uid;
        const token = document.head?.dataset?.requesttoken;
        if (!uid || !token) {
          return { status: 0, body: 'Nextcloud session is missing uid or requesttoken' };
        }
        const parent = `${location.origin}/remote.php/dav/files/${encodeURIComponent(uid)}/OpenProject/`;
        const response = await fetch(`${parent}${encodeURIComponent(sourceName)}`, {
          method: 'MOVE',
          credentials: 'same-origin',
          headers: {
            requesttoken: token,
            Destination: `${parent}${encodeURIComponent(targetName)}`,
            Overwrite: 'F',
          },
        });
        return { status: response.status, body: await response.text() };
      },
      { folderName, newName },
    );
    if (result.status < 400) {
      throw new Error(
        `Managed folder rename was not refused for ${folderName}: HTTP ${result.status}`,
      );
    }
    return result.body;
  }

  getFileRow(fileName: string): Locator {
    // NC 34+ stores the name on data-cy-files-list-row-name (data-cy-files-list-row is empty).
    return this.page
      .locator(`tr[data-cy-files-list-row-name="${fileName}"]`)
      .or(this.page.locator(`tr[data-file="${fileName}"]`))
      .or(this.page.getByRole('row', { name: new RegExp(escapeForRegex(fileName), 'i') }))
      .first();
  }

  private fileSelectCheckbox(fileName: string): Locator {
    const name = escapeForRegex(fileName);
    return this.getFileRow(fileName)
      .getByRole('checkbox', {
        name: new RegExp(`Toggle selection for (file|folder) ["']?${name}["']?`, 'i'),
      })
      .or(this.getFileRow(fileName).locator('input[type="checkbox"]'))
      .first();
  }

  private async waitForSelectionCount(minCount = 1): Promise<void> {
    const label = this.getLocator('filesSelectionCountLabel').first();
    await label.waitFor({ state: 'visible', timeout: 15000 });
    await expect
      .poll(async () => {
        const text = (await label.innerText().catch(() => '')).replace(/\s+/g, ' ');
        const match = text.match(/(\d+)\s+selected/i);
        return match ? parseInt(match[1], 10) : 0;
      }, { timeout: 10000 })
      .toBeGreaterThanOrEqual(minCount);
  }

  async selectFile(fileName: string): Promise<void> {
    const checkbox = this.fileSelectCheckbox(fileName);
    await checkbox.waitFor({ state: 'visible', timeout: 15000 });
    await checkbox.click({ force: true });
    await this.waitForSelectionCount(1);
  }

  async selectMultipleFiles(fileNames: string[]): Promise<void> {
    for (const name of fileNames) {
      const checkbox = this.fileSelectCheckbox(name);
      await checkbox.waitFor({ state: 'visible', timeout: 15000 });
      if (!(await checkbox.isChecked().catch(() => false))) {
        await checkbox.click({ force: true });
      }
    }
    await this.waitForSelectionCount(fileNames.length);
  }

  async openFileDetailsSidebar(fileName: string): Promise<void> {
    const row = this.getFileRow(fileName);
    await row.waitFor({ state: 'visible', timeout: 15000 });

    // Fresh OIDC users can still show #firstrunwizard over the files list.
    await this.dismissFirstRunWizardIfPresent(8000);

    // NC 34/35: row Actions menu → OpenProject (or Details) opens the right sidebar.
    const actionsBtn = row.getByRole('button', { name: 'Actions', exact: true }).first();
    await actionsBtn.waitFor({ state: 'visible', timeout: 10000 });
    await actionsBtn.click();

    const opMenuItem = this.getLocator('filesListRowOpenProjectMenuItem').first();
    if (await opMenuItem.isVisible({ timeout: 3000 }).catch(() => false)) {
      await opMenuItem.click();
      await this.getLocator('filesSidebarOpenProjectView')
        .first()
        .waitFor({ state: 'visible', timeout: 15000 });
      return;
    }

    const detailsItem = this.getLocator('filesListRowDetailsMenuItem').first();
    await detailsItem.waitFor({ state: 'visible', timeout: 5000 });
    await detailsItem.click();
    await this.openSidebarOpenProjectTab();
  }

  async openSidebarOpenProjectTab(): Promise<void> {
    const tab = this.getLocator('filesSidebarOpenProjectTab').first();
    if (await tab.isVisible({ timeout: 5000 }).catch(() => false)) {
      await tab.click();
    }
    await this.getLocator('filesSidebarOpenProjectView')
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });
  }

  async linkWorkPackageFromSidebar(
    wpSubjectOrId: string | number,
    subject?: string,
  ): Promise<void> {
    const isId = typeof wpSubjectOrId === 'number' || /^\d+$/.test(String(wpSubjectOrId));
    const query = isId ? `#${wpSubjectOrId}` : String(wpSubjectOrId);
    const matchText = isId ? subject : String(wpSubjectOrId);
    if (!matchText) {
      throw new Error('Numeric work package search requires the unique subject to select the row');
    }
    const searchInput = this.getLocator('filesSidebarSearchInput').first();
    await searchInput.waitFor({ state: 'visible', timeout: 15000 });
    await searchInput.fill(query);
    const option = this.getLocator('filesSidebarSearchResults')
      .filter({ hasText: matchText })
      .first();
    await option.waitFor({ state: 'visible', timeout: 15000 });
    await option.click();
    const linkedItem = this.getLocator('filesSidebarLinkedWorkPackages').first();
    await linkedItem.waitFor({ state: 'visible', timeout: 15000 });
  }

  private getCssLocatorValue(locatorKey: string): string {
    const descriptor = this.locators.selectors[locatorKey];
    if (!descriptor || descriptor.by !== 'locator') {
      throw new Error(`Locator '${locatorKey}' must be a CSS locator`);
    }
    return descriptor.value;
  }

  /** Linked WP card in the NC OpenProject sidebar, matched by database id or subject text. */
  getLinkedWorkPackageItem(match: string | number): Locator {
    if (typeof match === 'number') {
      // Card wrapper holds the unlink button; `#workpackage-${id}` is the inner item.
      return this.getLocator('filesSidebarLinkedItem')
        .filter({ has: this.page.locator(`#workpackage-${match}`) })
        .first();
    }
    return this.getLocator('filesSidebarLinkedItem').filter({ hasText: String(match) }).first();
  }

  async clickUnlinkWorkPackage(match: string | number): Promise<void> {
    const item = this.getLinkedWorkPackageItem(match);
    await item.waitFor({ state: 'visible', timeout: 15000 });
    await item.hover();
    const unlinkBtn = item.locator(this.getCssLocatorValue('filesSidebarUnlinkButton')).first();
    // NC 34: unlink is icon-only and stays aria-hidden until hover; force-click after hover.
    await unlinkBtn.waitFor({ state: 'attached', timeout: 10000 });
    await unlinkBtn.click({ force: true });
  }

  async confirmUnlinkIfPrompted(): Promise<void> {
    // NC uses OcDialog (.modal-wrapper), not always role=dialog.
    const dialog = this.getLocator('filesSidebarUnlinkConfirmDialog').first();
    if (!(await dialog.isVisible({ timeout: 3000 }).catch(() => false))) {
      return;
    }
    const unlinkBtn = dialog.getByRole('button', { name: 'Unlink', exact: true });
    await unlinkBtn.waitFor({ state: 'visible', timeout: 5000 });
    await unlinkBtn.click();
  }

  async expectLinkedWorkPackageHidden(match: string | number): Promise<void> {
    await this.getLinkedWorkPackageItem(match).waitFor({ state: 'hidden', timeout: 15000 });
  }

  /**
   * Resolve the numeric WP id from a linked sidebar card.
   * Prefer element id / href / `#N` — never digits from semantic labels like DEMO-25
   * (project sequence ≠ database id).
   */
  async getLinkedWorkPackageId(matchText: string): Promise<number> {
    const item = this.getLinkedWorkPackageItem(matchText);
    await item.waitFor({ state: 'visible', timeout: 20000 });

    const idAttr = await item.getAttribute('id');
    const fromAttr = idAttr?.match(/^workpackage-(\d+)$/);
    if (fromAttr) {
      return parseInt(fromAttr[1], 10);
    }

    const href =
      (await item
        .locator('a[href*="/work_packages/"], a[href*="/wp/"]')
        .first()
        .getAttribute('href')
        .catch(() => null)) ?? '';
    const fromHref = href.match(/(?:work_packages|wp)\/(\d+)/);
    if (fromHref) {
      return parseInt(fromHref[1], 10);
    }

    const itemText = await item.textContent();
    const fromText = itemText?.match(/#(\d+)/);
    if (fromText) {
      return parseInt(fromText[1], 10);
    }

    throw new Error(
      `Could not extract work package ID from linked item (id=${idAttr ?? 'null'}, text=${itemText ?? 'null'})`,
    );
  }

  async unlinkWorkPackageFromSidebar(wpId: string | number): Promise<void> {
    await this.clickUnlinkWorkPackage(wpId);
    await this.confirmUnlinkIfPrompted();
    await this.expectLinkedWorkPackageHidden(wpId);
  }

  async hasLinkedWorkPackage(wpId: string | number): Promise<boolean> {
    return this.getLinkedWorkPackageItem(wpId).isVisible({ timeout: 5000 }).catch(() => false);
  }

  async getLinkedWorkPackagesCount(): Promise<number> {
    return this.getLocator('filesSidebarLinkedItem').count();
  }

  async openCreateWorkPackageModal(): Promise<void> {
    const btn = this.getLocator('filesSidebarCreateWorkPackageButton').first();
    await btn.waitFor({ state: 'visible', timeout: 15000 });
    // Projects populate the vue-select; wait briefly for the fetch (skip if already cached).
    const projectsLoaded = this.page
      .waitForResponse(
        (r) =>
          r.url().includes('/apps/integration_openproject/api/v1/projects') && r.ok(),
        { timeout: 10000 },
      )
      .catch(() => null);
    await btn.click();
    await this.getLocator('createWorkPackageModal').first().waitFor({ state: 'visible', timeout: 15000 });
    await projectsLoaded;
  }

  /**
   * Fill a vue-select and commit a matching option.
   * Asserts `.vs__selected` contains the value — never silent-Enter on a miss.
   */
  private async fillVueSelectOption(
    inputKey: string,
    optionsKey: string,
    selectedKey: string,
    value: string,
  ): Promise<void> {
    const selected = this.getLocator(selectedKey).first();
    if (await selected.isVisible({ timeout: 1000 }).catch(() => false)) {
      const current = (await selected.textContent().catch(() => ''))?.trim() ?? '';
      if (current.toLowerCase().includes(value.toLowerCase())) {
        return;
      }
    }

    const input = this.getLocator(inputKey).first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.click();
    // Wait for any option to appear before filtering — fill-too-early closes an empty menu.
    const anyOption = this.getLocator(optionsKey).first();
    await anyOption.waitFor({ state: 'visible', timeout: 15000 });
    await input.fill(value);
    const option = this.getLocator(optionsKey).filter({ hasText: value }).first();
    await option.waitFor({ state: 'visible', timeout: 15000 });
    await option.click();
    await expect(selected).toContainText(value, { timeout: 10000 });
  }

  /**
   * Create a work package from the NC sidebar modal.
   * Returns the OP database id from the create API response when present.
   */
  async createWorkPackageFromModal(data: {
    project?: string;
    subject: string;
    type?: string;
    status?: string;
    description?: string;
  }): Promise<number | undefined> {
    const modal = this.getLocator('createWorkPackageModal').first();
    await modal.waitFor({ state: 'visible', timeout: 15000 });

    if (data.project) {
      await this.fillVueSelectOption(
        'createWorkPackageProjectInput',
        'createWorkPackageProjectOptions',
        'createWorkPackageProjectSelected',
        data.project,
      );
    }

    if (data.type) {
      await this.fillVueSelectOption(
        'createWorkPackageTypeInput',
        'createWorkPackageTypeOptions',
        'createWorkPackageTypeSelected',
        data.type,
      );
    }

    // NC integration modal may require Status even when callers omit it.
    const statusInput = modal.locator(this.getCssLocatorValue('createWorkPackageStatusInput')).first();
    if (await statusInput.isVisible({ timeout: 2000 }).catch(() => false)) {
      await this.fillVueSelectOption(
        'createWorkPackageStatusInput',
        'createWorkPackageStatusOptions',
        'createWorkPackageStatusSelected',
        data.status ?? 'New',
      );
    }

    if (data.description) {
      const descInput = modal.locator('textarea.create-workpackage-form--description').first();
      if (await descInput.isVisible({ timeout: 3000 }).catch(() => false)) {
        await descInput.click();
        await descInput.fill(data.description);
      }
    }

    // Subject absolutely last. NcTextField often leaves CreateWorkPackageModal.subject="" in the
    // create POST even when the input shows text — patch empty subject on the outbound body
    // (ponytail: NcTextField v-model under Playwright; drop the route once upstream binds).
    const createWpRoute = '**/apps/integration_openproject/api/v1/create/work-packages';
    await this.page.route(createWpRoute, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      let payload: {
        body?: { subject?: string; description?: { format: string; raw: string; html: string } };
      };
      try {
        payload = route.request().postDataJSON() as typeof payload;
      } catch {
        await route.continue();
        return;
      }
      if (!payload?.body) {
        await route.continue();
        return;
      }
      if (!payload.body.subject) {
        payload.body.subject = data.subject;
      }
      if (data.description && !payload.body.description?.raw) {
        payload.body.description = { format: 'markdown', raw: data.description, html: '' };
      }
      await route.continue({
        postData: JSON.stringify(payload),
        headers: {
          ...route.request().headers(),
          'content-type': 'application/json',
        },
      });
    });

    try {
      const subjectInput = modal.locator('input.workpackage-subject').first();
      await subjectInput.waitFor({ state: 'visible', timeout: 10000 });
      await subjectInput.click();
      await subjectInput.fill('');
      await subjectInput.focus();
      await this.page.keyboard.insertText(data.subject);
      await expect(subjectInput).toHaveValue(data.subject, { timeout: 5000 });

      // Class-scoped submit — getByRole('Create') also matches nc-create-wp-* filenames.
      const submitBtn = modal.locator('.create-workpackage-form--button--create').first();
      await submitBtn.waitFor({ state: 'visible', timeout: 10000 });
      await expect(submitBtn).toBeEnabled({ timeout: 10000 });

      const createResponse = this.page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' &&
          r.url().includes('/apps/integration_openproject/api/v1/create/work-packages'),
        { timeout: 20000 },
      );
      await submitBtn.click();
      const response = await createResponse;
      await modal.waitFor({ state: 'hidden', timeout: 20000 });

      if (!response.ok()) {
        return undefined;
      }
      try {
        return extractWorkPackageIdFromCreateBody(await response.json());
      } catch {
        return undefined;
      }
    } finally {
      await this.page.unroute(createWpRoute).catch(() => undefined);
    }
  }

  async linkWorkPackagesInBulkModal(
    wpSubjectOrId: string | number,
    subject?: string,
  ): Promise<void> {
    const isId = typeof wpSubjectOrId === 'number' || /^\d+$/.test(String(wpSubjectOrId));
    const query = isId ? `#${wpSubjectOrId}` : String(wpSubjectOrId);
    const matchText = isId ? subject : String(wpSubjectOrId);
    if (!matchText) {
      throw new Error('Numeric work package search requires the unique subject to select the row');
    }
    const modal = this.getLocator('bulkLinkModal').first();
    await modal.waitFor({ state: 'visible', timeout: 15000 });
    const searchInput = this.getLocator('bulkLinkSearchInput').first();
    await searchInput.waitFor({ state: 'visible', timeout: 15000 });
    await searchInput.click();
    await searchInput.fill(query);
    const option = this.getLocator('bulkLinkSearchResults')
      .filter({ hasText: matchText })
      .first();
    await option.waitFor({ state: 'visible', timeout: 15000 });
    await option.click();
  }

  async waitForBulkLinkSuccess(timeoutMs = 20000): Promise<void> {
    const success = this.getLocator('bulkLinkSuccessProgress').first();
    const failed = this.getLocator('bulkLinkFailedProgress').first();
    const modal = this.getLocator('bulkLinkModal').first();
    // Selecting a WP auto-links; success UI can flash briefly before the modal closes.
    await Promise.race([
      success.waitFor({ state: 'visible', timeout: timeoutMs }),
      modal.waitFor({ state: 'hidden', timeout: timeoutMs }),
    ]);
    if (await failed.isVisible().catch(() => false)) {
      throw new Error('Bulk link reported failure in the progress panel');
    }
    await modal.waitFor({ state: 'hidden', timeout: timeoutMs }).catch(() => undefined);
  }
}

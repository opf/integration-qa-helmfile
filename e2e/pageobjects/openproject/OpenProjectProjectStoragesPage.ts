import { Page } from '@playwright/test';
import { OpenProjectBasePage } from './OpenProjectBasePage';
import { OpenProjectHomePage } from './OpenProjectHomePage';
import { resolveProjectIdentifier } from '../../utils/openproject-api';

/**
 * Page object for a project's external file storages settings page.
 * Supports adding Nextcloud storage via the UI.
 */
export class OpenProjectProjectStoragesPage extends OpenProjectBasePage {
  constructor(page: Page) {
    super(page);
  }

  /**
   * Navigate to a project's external file storages page.
   */
  async navigateToProjectStorages(projectIdentifier: string): Promise<void> {
    const identifier = await resolveProjectIdentifier(projectIdentifier);
    await this.navigateToProjectStoragesExternal(identifier);
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
      `.*/projects/${escaped}/settings/project_storages/external_file_storages.*`
    );
    await this.page.waitForURL(pattern, { timeout: 15000 });
  }

  /**
   * Check if Nextcloud storage row is already present on the page.
   * Assumes we are on the project storages external page.
   */
  async hasNextcloudStorage(): Promise<boolean> {
    const nextcloudStorageRow = this.getLocator('nextcloudStorageRow');
    const count = await nextcloudStorageRow.count();
    return count > 0;
  }

  /**
   * Click New storage and wait for the add-storage wizard.
   * Assumes we are on the project storages external page.
   */
  async openNewStorageForm(): Promise<void> {
    const newStorageLink = this.getLocator('newStorageLink');
    await newStorageLink.waitFor({ state: 'visible', timeout: 10000 });
    await newStorageLink.click();
    await this.page.waitForURL(/\/projects\/[^/]+\/settings\/project_storages\/new/, {
      timeout: 15000,
    });

    const addFileStorageHeading = this.getLocator('addFileStorageHeading').first();
    await addFileStorageHeading.waitFor({ state: 'visible', timeout: 10000 });
  }

  /**
   * Open the storage dropdown and assert options are available.
   * Assumes we are on the add-storage wizard page.
   */
  async openStorageDropdown(): Promise<void> {
    // EnjoyHint can reappear on the new-storage form and block the <select>.
    const homePage = new OpenProjectHomePage(this.page);
    await homePage.dismissTutorialOverlayIfPresent();

    const storageDropdown = this.getLocator('storageDropdown');
    await storageDropdown.waitFor({ state: 'visible', timeout: 10000 });
    await storageDropdown.click();

    const optionCount = await storageDropdown.locator('option').count();
    if (optionCount === 0) {
      throw new Error('Storage dropdown has no available file storage options.');
    }
  }

  /**
   * Select a Nextcloud storage option and click Continue.
   * Assumes we are on the add-storage wizard page.
   */
  async selectNextcloudStorageAndContinue(): Promise<void> {
    const storageDropdown = this.getLocator('storageDropdown');
    await storageDropdown.waitFor({ state: 'visible', timeout: 10000 });

    const selectedOption = storageDropdown.locator('option:checked');
    const selectedText = (await selectedOption.textContent())?.toLowerCase() ?? '';
    if (!selectedText.includes('nextcloud')) {
      const nextcloudOption = storageDropdown.locator('option', { hasText: /nextcloud/i }).first();
      if ((await nextcloudOption.count()) === 0) {
        throw new Error('Nextcloud option is not available in the storage dropdown.');
      }
      const nextcloudValue = await nextcloudOption.getAttribute('value');
      if (!nextcloudValue) {
        throw new Error('Nextcloud option is missing a value attribute.');
      }
      await storageDropdown.selectOption(nextcloudValue);
    }

    const continueButton = this.getLocator('continueButton');
    await continueButton.waitFor({ state: 'visible', timeout: 10000 });
    await continueButton.click();

    const automaticFolderModeRadio = this.getLocator('automaticFolderModeRadio');
    await automaticFolderModeRadio.waitFor({ state: 'visible', timeout: 10000 });
  }

  /**
   * Ensure AMPF (automatic) folder mode is selected and click Add.
   * Assumes we are on the folder-mode step of the wizard.
   */
  async selectAutomaticFolderModeAndAdd(): Promise<void> {
    const automaticFolderModeRadio = this.getLocator('automaticFolderModeRadio');
    await automaticFolderModeRadio.waitFor({ state: 'visible', timeout: 10000 });
    if (!(await automaticFolderModeRadio.isChecked())) {
      await automaticFolderModeRadio.check();
    }

    const addButton = this.getLocator('addButton');
    await addButton.waitFor({ state: 'visible', timeout: 10000 });

    // Flash text alone is unreliable: Primer Banner + #polite both say
    // "Successful creation." and trip Playwright strict mode. Wait for the
    // create POST, return URL, and durable storage row instead.
    const createResponse = this.page.waitForResponse(
      (response) => {
        if (response.request().method() !== 'POST') {
          return false;
        }
        if (!/project_storages/.test(response.url())) {
          return false;
        }
        const status = response.status();
        return status >= 200 && status < 400;
      },
      { timeout: 30000 }
    );
    await addButton.click();
    await createResponse;

    await this.page.waitForURL(
      /\/projects\/[^/]+\/settings\/project_storages\/external_file_storages/,
      { timeout: 15000 }
    );
    await this.getLocator('nextcloudStorageRow')
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });
  }

  /**
   * Add Nextcloud storage to the current project via the UI.
   * Assumes we are on the project storages external page and storage is not yet linked.
   */
  async addNextcloudStorage(): Promise<void> {
    const homePage = new OpenProjectHomePage(this.page);
    await homePage.dismissTutorialOverlayIfPresent();
    await this.openNewStorageForm();
    await this.openStorageDropdown();
    await this.selectNextcloudStorageAndContinue();
    await this.selectAutomaticFolderModeAndAdd();
  }

  /** Close the Nextcloud login nudge when the current user has not granted storage access. */
  async dismissOAuthGrantNudgeIfPresent(): Promise<void> {
    const later = this.getLocator('oauthGrantNudgeLaterButton').first();
    if (await later.isVisible({ timeout: 3000 }).catch(() => false)) {
      await later.click();
      await later.waitFor({ state: 'hidden', timeout: 10000 });
    }
  }

  /** Open the edit form for the Nextcloud project storage row. */
  async openNextcloudStorageEdit(): Promise<void> {
    await this.dismissOAuthGrantNudgeIfPresent();
    const edit = this.getLocator('nextcloudStorageEditButton').first();
    await edit.waitFor({ state: 'visible', timeout: 10000 });
    await edit.click();
    await this.page.waitForURL(/\/settings\/project_storages\/\d+\/edit/, { timeout: 15000 });
    await this.getLocator('automaticFolderModeRadio').waitFor({ state: 'visible', timeout: 10000 });
  }

  /**
   * Change folder mode on the edit form and save.
   * `automatic` is AMPF; `inactive` is No specific folder.
   */
  async setProjectFolderModeAndSave(mode: 'automatic' | 'inactive'): Promise<void> {
    const radio =
      mode === 'automatic'
        ? this.getLocator('automaticFolderModeRadio')
        : this.getLocator('inactiveFolderModeRadio');
    await radio.waitFor({ state: 'visible', timeout: 10000 });
    await radio.check();
    const save = this.getLocator('projectStorageSaveButton').first();
    await save.waitFor({ state: 'visible', timeout: 10000 });
    await save.click();
    await this.page.waitForURL(
      /\/projects\/[^/]+\/settings\/project_storages\/external_file_storages/,
      { timeout: 15000 },
    );
    await this.getLocator('nextcloudStorageRow').first().waitFor({ state: 'visible', timeout: 15000 });
  }

  /**
   * Remove the Nextcloud project storage row (if present) so AMPF can be re-linked.
   */
  async removeNextcloudStorageIfPresent(): Promise<boolean> {
    if (!(await this.hasNextcloudStorage())) {
      return false;
    }
    const homePage = new OpenProjectHomePage(this.page);
    await homePage.dismissTutorialOverlayIfPresent();
    const removeBtn = this.getLocator('nextcloudStorageRemoveButton').first();
    await removeBtn.waitFor({ state: 'visible', timeout: 10000 });
    await removeBtn.click();
    const confirm = this.getLocator('storageRemoveConfirmButton').first();
    if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) {
      await confirm.click();
    }
    await this.getLocator('nextcloudStorageRow')
      .first()
      .waitFor({ state: 'hidden', timeout: 30000 })
      .catch(() => undefined);
    return true;
  }
}

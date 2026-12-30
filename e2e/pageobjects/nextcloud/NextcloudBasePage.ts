import { Page } from '@playwright/test';
import { BasePage } from '../base/BasePage';
import { testConfig } from '../../utils/config';
import { resolveServiceNavigationUrl } from '../../utils/url-helpers';
import { getErrorMessage } from '../../utils/error-utils';
import { logDebug, logWarn } from '../../utils/logger';

/** Cap individual dismiss actions so optional overlays cannot burn the full test timeout. */
const DISMISS_ACTION_TIMEOUT_MS = 5000;
const WIZARD_APPEARANCE_CAP_MS = 8000;

export abstract class NextcloudBasePage extends BasePage {
  constructor(page: Page) {
    super(page, 'nextcloud.json');
  }

  /**
   * Only the scoped firstrunwizard root counts as present.
   * Bare role=dialog / substring "Skip" matches caused false positives on OIDC settings.
   */
  private async isFirstRunWizardVisible(): Promise<boolean> {
    return this.getLocator('firstRunWizard').first().isVisible().catch(() => false);
  }

  private async waitForFirstRunWizard(appearanceTimeout: number): Promise<boolean> {
    const cappedAppearance = Math.min(Math.max(appearanceTimeout, 0), WIZARD_APPEARANCE_CAP_MS);
    if (cappedAppearance === 0) {
      return this.isFirstRunWizardVisible();
    }
    return this.getLocator('firstRunWizard')
      .first()
      .waitFor({ state: 'visible', timeout: cappedAppearance })
      .then(() => true)
      .catch(() => false);
  }

  protected getUrlEnvVar(): string {
    return 'NEXTCLOUD_URL';
  }

  protected resolveNavigationUrl(): string {
    return resolveServiceNavigationUrl(
      process.env.NEXTCLOUD_URL,
      process.env.NEXTCLOUD_HOST,
      testConfig.nextcloud.host,
      this.locators.url,
    );
  }

  /** Persist dismiss so later navigations do not reopen the wizard. */
  private async persistFirstRunWizardDismissed(): Promise<void> {
    await this.page.evaluate(async () => {
      const token =
        (document.querySelector('head') as HTMLElement | null)?.dataset?.requesttoken ||
        (window as unknown as { OC?: { requestToken?: string } }).OC?.requestToken ||
        '';
      for (const path of ['/apps/firstrunwizard/wizard', '/index.php/apps/firstrunwizard/wizard']) {
        const response = await fetch(path, {
          method: 'DELETE',
          headers: { requesttoken: token },
          credentials: 'same-origin',
        });
        if (response.ok || response.status === 404) {
          return;
        }
      }
    });
  }

  /**
   * Optionally dismiss Nextcloud's first-run wizard when `#firstrunwizard` is visible.
   * Soft: never throws — false positives / dismiss failures must not fail the test.
   */
  protected async dismissFirstRunWizardIfPresent(appearanceTimeout = 5000): Promise<boolean> {
    try {
      const wizardAppeared = await this.waitForFirstRunWizard(appearanceTimeout);
      if (!wizardAppeared) {
        logDebug('[Nextcloud] First-run wizard not shown');
        return false;
      }

      logDebug('[Nextcloud] First-run wizard detected, dismissing it');

      const wizard = this.getLocator('firstRunWizard').first();
      const skipButton = this.getLocator('firstRunWizardSkipButton').first();
      const closeButton = this.getLocator('firstRunWizardCloseButton').first();

      // NC 35 intro has Skip. NC 32 intro has neither Skip nor Close until the video ends.
      if (await skipButton.isVisible().catch(() => false)) {
        await skipButton.click({ timeout: DISMISS_ACTION_TIMEOUT_MS }).catch((error: unknown) => {
          logDebug(
            '[Nextcloud] First-run wizard skip button was not clicked:',
            getErrorMessage(error),
          );
        });
      }

      if (await closeButton.isVisible().catch(() => false)) {
        const dismissRequest = this.page
          .waitForResponse(
            (response) => {
              return (
                response.url().includes('/apps/firstrunwizard/wizard') &&
                response.request().method() === 'DELETE'
              );
            },
            { timeout: DISMISS_ACTION_TIMEOUT_MS },
          )
          .catch((error: unknown) => {
            logDebug(
              '[Nextcloud] First-run wizard dismiss request was not observed:',
              getErrorMessage(error),
            );
            return null;
          });
        await closeButton.click({ timeout: DISMISS_ACTION_TIMEOUT_MS }).catch((error: unknown) => {
          logDebug(
            '[Nextcloud] First-run wizard close button was not clicked:',
            getErrorMessage(error),
          );
        });
        await dismissRequest;
      }

      if (await this.isFirstRunWizardVisible()) {
        // DELETE persists "don't show again"; the open Vue modal still needs a reload.
        await this.persistFirstRunWizardDismissed().catch((error: unknown) => {
          logDebug(
            '[Nextcloud] First-run wizard DELETE fallback failed:',
            getErrorMessage(error),
          );
        });
        await this.page.reload({ waitUntil: 'domcontentloaded' });
      } else {
        await this.persistFirstRunWizardDismissed().catch(() => undefined);
      }

      await wizard.waitFor({ state: 'hidden', timeout: DISMISS_ACTION_TIMEOUT_MS }).catch(() => undefined);

      if (await this.isFirstRunWizardVisible()) {
        logWarn('[Nextcloud] First-run wizard still visible after dismiss');
        return false;
      }
      return true;
    } catch (error: unknown) {
      logWarn('[Nextcloud] Failed to dismiss first-run wizard:', getErrorMessage(error));
      return false;
    }
  }

  protected get baseUrl(): string {
    return resolveServiceNavigationUrl(
      process.env.NEXTCLOUD_URL,
      process.env.NEXTCLOUD_HOST,
      testConfig.nextcloud.host,
      this.locators.url,
    );
  }
}

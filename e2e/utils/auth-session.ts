/**
 * Playwright storageState cache for E2E personas.
 * auth-setup warms base files in e2e/.auth/*.json; workers use e2e/.auth/w{N}/
 * (copy-on-first-use from base). Prefer project `use.storageState` /
 * `browser.newContext({ storageState })` when a whole file stays on one persona.
 */
import type { BrowserContext, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { getErrorMessage } from './error-utils';
import { logInfo, logWarn } from './logger';

export type AuthPersona = 'storage-admin' | 'integration' | 'secondary' | 'nc-admin';

export type SessionOptions = {
  /** Skip restore/save — full UI login for specs that assert login UX. */
  cold?: boolean;
};

/** 'base' = auth-setup warmed files; 'worker' = per-parallelIndex copy. */
export type PersonaScope = 'base' | 'worker';

type StorageStateFile = {
  cookies?: Array<Parameters<BrowserContext['addCookies']>[0][number]>;
};

const AUTH_DIR = path.resolve(__dirname, '..', '.auth');

function parallelIndex(): number {
  const raw = process.env.TEST_PARALLEL_INDEX;
  if (raw === undefined || raw === '') {
    return 0;
  }
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? 0 : n;
}

function workerAuthDir(): string {
  return path.join(AUTH_DIR, `w${parallelIndex()}`);
}

function basePersonaPath(persona: AuthPersona): string {
  return path.join(AUTH_DIR, `${persona}.json`);
}

/** Copy base → worker file once so parallel workers never share a path. */
function ensureWorkerPersona(persona: AuthPersona): string {
  const dir = workerAuthDir();
  const dest = path.join(dir, `${persona}.json`);
  if (fs.existsSync(dest)) {
    return dest;
  }
  fs.mkdirSync(dir, { recursive: true });
  const src = basePersonaPath(persona);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
    logInfo(
      '[auth-session] copied base persona %s → w%s',
      persona,
      parallelIndex(),
    );
  }
  return dest;
}

export function personaPath(
  persona: AuthPersona,
  scope: PersonaScope = 'worker',
): string {
  if (scope === 'base') {
    return basePersonaPath(persona);
  }
  return ensureWorkerPersona(persona);
}

/** Wipe and recreate .auth (call at start of auth.setup). */
export function clearAuthDir(): void {
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  logInfo('[auth-session] cleared %s', AUTH_DIR);
}

export function invalidatePersona(
  persona: AuthPersona,
  scope: PersonaScope = 'worker',
): void {
  // Resolve without copy-on-first-use — do not recreate the file we are deleting.
  const file =
    scope === 'base'
      ? basePersonaPath(persona)
      : path.join(workerAuthDir(), `${persona}.json`);
  if (!fs.existsSync(file)) {
    return;
  }
  fs.unlinkSync(file);
  logWarn('[auth-session] invalidated persona %s (%s)', persona, scope);
}

export function personaFileExists(
  persona: AuthPersona,
  scope: PersonaScope = 'worker',
): boolean {
  return fs.existsSync(personaPath(persona, scope));
}

export async function savePersona(
  context: BrowserContext,
  persona: AuthPersona,
  scope: PersonaScope = 'worker',
): Promise<void> {
  const file = personaPath(persona, scope);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await context.storageState({ path: file });
  logInfo('[auth-session] saved persona %s (%s)', persona, scope);
}

/**
 * Replace context cookies with a saved persona. Returns false when missing/corrupt.
 * Session cookies are enough for OP/NC/KC auth.
 */
export async function restorePersona(
  context: BrowserContext,
  persona: AuthPersona,
  scope: PersonaScope = 'worker',
): Promise<boolean> {
  const file = personaPath(persona, scope);
  if (!fs.existsSync(file)) {
    return false;
  }

  let state: StorageStateFile;
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8')) as StorageStateFile;
  } catch (error: unknown) {
    logWarn(
      '[auth-session] corrupt persona %s: %s',
      persona,
      getErrorMessage(error),
    );
    invalidatePersona(persona, scope);
    return false;
  }

  if (!Array.isArray(state.cookies) || state.cookies.length === 0) {
    logWarn('[auth-session] empty cookies for persona %s', persona);
    invalidatePersona(persona, scope);
    return false;
  }

  await context.clearCookies();
  await context.addCookies(state.cookies);
  return true;
}

/**
 * Restore persona cookies when possible; otherwise run login and save (unless cold).
 * Trusts restored cookies (no probe navigation) — stale sessions fail on the first
 * real step; the next cold login path / helper call re-logins.
 */
export async function ensureWithRecovery(
  page: Page,
  persona: AuthPersona,
  opts: {
    cold?: boolean;
    login: () => Promise<void>;
  },
): Promise<'restored' | 'logged-in' | 'cold'> {
  if (opts.cold) {
    await page.context().clearCookies();
    await opts.login();
    return 'cold';
  }

  const restored = await restorePersona(page.context(), persona);
  if (restored) {
    logInfo('[auth-session] restored persona %s', persona);
    return 'restored';
  }

  await page.context().clearCookies();
  await opts.login();
  await savePersona(page.context(), persona);
  return 'logged-in';
}

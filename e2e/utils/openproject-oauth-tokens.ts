import { execFile } from 'child_process';
import { promisify } from 'util';
import type { Page } from '@playwright/test';
import { getErrorMessage } from './error-utils';
import { resolveEnvName, resolveHosts } from './env-hosts';
import { logInfo, logWarn } from './logger';
import { resolveProjectIdentifier } from './openproject-api';

const execFileAsync = promisify(execFile);

const DEFAULT_NAMESPACE = process.env.KUBERNETES_NAMESPACE || 'opnc-integration';

let kubectlAvailableCache: boolean | undefined;

/** True when the kubectl binary is on PATH (cluster access may still fail later). */
export async function isKubectlAvailable(): Promise<boolean> {
  if (kubectlAvailableCache !== undefined) {
    return kubectlAvailableCache;
  }
  try {
    await execFileAsync('kubectl', ['version', '--client', '--output=yaml'], {
      timeout: 10_000,
    });
    kubectlAvailableCache = true;
  } catch {
    kubectlAvailableCache = false;
  }
  return kubectlAvailableCache;
}

/** Local kubectl, or CI/Docker SSH into the preview host (`E2E_CLUSTER_SSH_*`). */
export function isClusterSshConfigured(): boolean {
  return Boolean(
    process.env.E2E_CLUSTER_SSH_HOST?.trim() &&
      process.env.E2E_CLUSTER_SSH_KEY_FILE?.trim(),
  );
}

export async function isClusterExecAvailable(): Promise<boolean> {
  if (isClusterSshConfigured()) {
    return true;
  }
  return isKubectlAvailable();
}

function isKubectlMissingError(error: unknown): boolean {
  const err = error as { code?: string; message?: string };
  return (
    err?.code === 'ENOENT' ||
    /spawn kubectl ENOENT/i.test(err?.message ?? '') ||
    /kubectl.*not found/i.test(err?.message ?? '') ||
    /spawn ssh ENOENT/i.test(err?.message ?? '')
  );
}

/** Build argv for local kubectl or `ssh … kubectl` (exported for assert self-check). */
export function buildRailsRunnerArgv(
  ruby: string,
  options: { namespace?: string } = {},
): { command: string; args: string[] } {
  // Empty KUBERNETES_NAMESPACE from docker-compose must not win over the default.
  const namespace =
    options.namespace || process.env.KUBERNETES_NAMESPACE || DEFAULT_NAMESPACE;
  const kubectlArgs = [
    '-n',
    namespace,
    'exec',
    'deploy/openproject-web',
    '-c',
    'openproject',
    '--',
    'bundle',
    'exec',
    'rails',
    'runner',
    ruby,
  ];

  const sshHost = process.env.E2E_CLUSTER_SSH_HOST?.trim();
  const sshKey = process.env.E2E_CLUSTER_SSH_KEY_FILE?.trim();
  if (sshHost && sshKey) {
    const sshUser = process.env.E2E_CLUSTER_SSH_USER?.trim() || 'root';
    const sshCert = process.env.E2E_CLUSTER_SSH_CERT_FILE?.trim();
    const args = [
      '-i',
      sshKey,
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
    ];
    if (sshCert) {
      args.push('-o', `CertificateFile=${sshCert}`);
    }
    // Remote argv after host must stay a single remote command string for OpenSSH.
    args.push(`${sshUser}@${sshHost}`, `kubectl ${kubectlArgs.map(shellSingleQuote).join(' ')}`);
    return { command: 'ssh', args };
  }

  return { command: 'kubectl', args: kubectlArgs };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function railsRunner(
  ruby: string,
  options: { namespace?: string } = {},
): Promise<string> {
  const { command, args } = buildRailsRunnerArgv(ruby, options);
  if (command === 'kubectl' && !(await isKubectlAvailable())) {
    const missing = new Error('spawn kubectl ENOENT') as Error & { code: string };
    missing.code = 'ENOENT';
    throw missing;
  }
  const { stdout, stderr } = await execFileAsync(command, args, {
    timeout: 120_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (stderr?.trim()) {
    logWarn('rails runner stderr: %s', stderr.trim().slice(0, 400));
  }
  return stdout;
}

/**
 * Expire OpenProject→Nextcloud storage access tokens for a user while keeping refresh_token.
 * Uses kubectl rails runner locally, or SSH→kubectl when `E2E_CLUSTER_SSH_*` is set (CI).
 *
 * Silent refresh relies on expires_in + created_at: access is treated expired when
 * created_at + expires_in is in the past.
 */
export async function expireOpenProjectStorageAccessTokens(
  userLogin: string,
  options: { namespace?: string } = {},
): Promise<number> {
  const login = userLogin.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const ruby = [
    `u = User.find_by(login: '${login}') || User.find_by(mail: '${login}')`,
    `raise "OpenProject user '${login}' not found" unless u`,
    `scope = OAuthClientToken.where(user_id: u.id)`,
    `n = scope.count`,
    `raise "No OAuthClientToken rows for user '${login}'" if n.zero?`,
    `scope.find_each { |t| t.update_columns(created_at: 2.hours.ago, expires_in: 1, updated_at: Time.current) }`,
    `puts n`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    const lines = stdout
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const count = Number(lines[lines.length - 1]);
    if (!Number.isFinite(count) || count < 1) {
      throw new Error(`Unexpected rails runner output: ${stdout.slice(0, 300)}`);
    }
    logInfo('Expired %s OAuthClientToken access token(s) for %s', count, userLogin);
    return count;
  } catch (error: unknown) {
    throw new Error(
      `Failed to expire OAuthClientToken for '${userLogin}': ${getErrorMessage(error)}`,
    );
  }
}

export interface StorageOauthClientCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Read Nextcloud OAuth client credentials stored on the OP storage (oauth_clients table).
 * Used to re-enter the same values in Admin → File storages (non-destructive).
 */
/**
 * Delete all OAuthClientToken rows for a user (refresh + access). Prefer UI revoke when
 * visible; this is the reliable fallback matching Squash "delete token record".
 */
export async function deleteOpenProjectStorageOAuthTokens(
  userLogin: string,
  options: { namespace?: string } = {},
): Promise<number> {
  const login = userLogin.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const ruby = [
    `u = User.find_by(login: '${login}') || User.find_by(mail: '${login}')`,
    `raise "OpenProject user '${login}' not found" unless u`,
    `n = OAuthClientToken.where(user_id: u.id).delete_all`,
    `puts n`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    const lines = stdout
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const count = Number(lines[lines.length - 1]);
    if (!Number.isFinite(count)) {
      throw new Error(`Unexpected rails runner output: ${stdout.slice(0, 300)}`);
    }
    logInfo('Deleted %s OAuthClientToken row(s) for %s', count, userLogin);
    return count;
  } catch (error: unknown) {
    throw new Error(
      `Failed to delete OAuthClientToken for '${userLogin}': ${getErrorMessage(error)}`,
    );
  }
}

/** Run AMPF managed-folder sync to completion for the first/named storage. */
export async function runAutomaticallyManagedStorageSync(
  options: { namespace?: string; storageName?: string } = {},
): Promise<boolean> {
  if (!(await isKubectlAvailable())) {
    logWarn(
      'kubectl unavailable — skipping AutomaticallyManagedStorageSyncJob; relying on waiter',
    );
    return false;
  }
  const name = (options.storageName ?? 'nextcloud').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  // After sync, surface AMPF health_reason so NEX-738-class errors fail fast (same text as Admin UI).
  const ruby = [
    `s = Storages::Storage.find_by(name: '${name}') || Storages::Storage.first`,
    `raise 'No file storage found' unless s`,
    `Storages::AutomaticallyManagedStorageSyncJob.perform_now(s)`,
    `s.reload`,
    `status = s.respond_to?(:health_status) ? s.health_status.to_s : ''`,
    `reason = s.respond_to?(:health_reason) ? s.health_reason.to_s : ''`,
    `puts 'ampf_health status=' + status + ' reason=' + reason`,
    `msg = reason.empty? ? status : reason`,
    `raise('AMPF sync Error: ' + msg) if %w[error unhealthy].include?(status) || reason.include?('insufficient_privileges') || reason.include?('Insufficient privileges')`,
    `puts 'ok'`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    if (!stdout.includes('ok')) {
      throw new Error(`Sync job finished without ok marker: ${stdout.slice(0, 300)}`);
    }
    logInfo('AutomaticallyManagedStorageSyncJob completed for storage');
    return true;
  } catch (error: unknown) {
    if (isKubectlMissingError(error)) {
      logWarn(
        'kubectl unavailable — skipping AutomaticallyManagedStorageSyncJob; relying on waiter',
      );
      return false;
    }
    // Match product raise on execFile stderr only — error.message includes the ruby argv
    // (raise('AMPF sync Error: ' + msg)…) and false-positives as NEX-738.
    const stderr =
      error && typeof error === 'object' && 'stderr' in error
        ? String((error as { stderr?: unknown }).stderr ?? '')
        : '';
    const ampfMatches = [...stderr.matchAll(/AMPF sync Error:\s*(.+)/gi)];
    if (ampfMatches.length > 0) {
      const reason = ampfMatches[ampfMatches.length - 1][1].split('\n')[0].trim();
      throw new Error(`AMPF sync Error: ${reason}`);
    }
    throw new Error(
      `Failed to run AutomaticallyManagedStorageSyncJob: ${getErrorMessage(error)}`,
    );
  }
}

export type CleanupUncontaineredFileLinksResult = 'ran' | 'skipped';

/**
 * Purge file links whose container (work package) was deleted.
 * Uses kubectl + rails runner (requires cluster access; not available inside Docker E2E).
 * Returns `skipped` when kubectl is missing so callers can fall back to API cleanup.
 */
export async function runCleanupUncontaineredFileLinksJob(
  options: { namespace?: string } = {},
): Promise<CleanupUncontaineredFileLinksResult> {
  if (!(await isKubectlAvailable())) {
    logWarn('kubectl unavailable — skipping CleanupUncontaineredFileLinksJob');
    return 'skipped';
  }
  const ruby = [
    `Storages::CleanupUncontaineredFileLinksJob.perform_now`,
    `puts 'ok'`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    if (!stdout.includes('ok')) {
      throw new Error(`Cleanup job finished without ok marker: ${stdout.slice(0, 300)}`);
    }
    logInfo('CleanupUncontaineredFileLinksJob completed');
    return 'ran';
  } catch (error: unknown) {
    if (isKubectlMissingError(error)) {
      logWarn('kubectl unavailable — skipping CleanupUncontaineredFileLinksJob');
      return 'skipped';
    }
    throw new Error(
      `Failed to run CleanupUncontaineredFileLinksJob: ${getErrorMessage(error)}`,
    );
  }
}

/** Project role without storage file perms (AMPF sync → NC ACL 0). */
export const E2E_NO_FILES_ROLE = 'E2E No Files';

/**
 * Keep OP project membership (WP access) but strip file-storage permissions so AMPF
 * sync sets Nextcloud ACL to 0. Raw NC ACL strips are undone by the next sync when the
 * user still has read_files/write_files on a Member role.
 *
 * Returns true when kubectl rails runner completed (includes sync). Returns false when
 * kubectl is unavailable — callers use Admin UI role + membership API + Sync now.
 */
export async function revokeAmpfAccessByStrippingFilePermissions(
  userLogin: string,
  projectIdentifier: string,
  options: { namespace?: string; storageName?: string } = {},
): Promise<boolean> {
  if (!(await isKubectlAvailable())) {
    return false;
  }
  const login = userLogin.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const project = (await resolveProjectIdentifier(projectIdentifier))
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
  const roleName = E2E_NO_FILES_ROLE.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const storageName = (options.storageName ?? 'nextcloud')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");

  const ruby = [
    `role = ProjectRole.find_or_initialize_by(name: '${roleName}')`,
    `role.permissions = %i[view_project view_work_packages view_file_links]`,
    `role.save!`,
    `u = User.find_by(login: '${login}') || User.find_by(mail: '${login}')`,
    `raise "OpenProject user '${login}' not found" unless u`,
    `p = Project.find_by(identifier: '${project}') || Project.find_by(name: '${project}')`,
    `raise "OpenProject project '${project}' not found" unless p`,
    `m = Member.find_by(user_id: u.id, project_id: p.id)`,
    `raise "No membership for '${login}' on '${project}'" unless m`,
    `m.role_ids = [role.id]`,
    `m.save!`,
    `s = Storages::Storage.find_by(name: '${storageName}') || Storages::Storage.first`,
    `raise 'No file storage found' unless s`,
    `Storages::AutomaticallyManagedStorageSyncJob.perform_now(s)`,
    `puts 'ok'`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    if (!stdout.includes('ok')) {
      throw new Error(`Role strip + sync finished without ok: ${stdout.slice(0, 300)}`);
    }
    logInfo(
      'Stripped file permissions for %s on %s (role %s) and ran AMPF sync',
      userLogin,
      projectIdentifier,
      E2E_NO_FILES_ROLE,
    );
    return true;
  } catch (error: unknown) {
    throw new Error(
      `Failed to revoke AMPF access for '${userLogin}' on '${projectIdentifier}': ${getErrorMessage(error)}`,
    );
  }
}

export async function getNextcloudStorageOauthClientCredentials(
  options: { namespace?: string; storageName?: string } = {},
): Promise<StorageOauthClientCredentials> {
  const name = (options.storageName ?? 'nextcloud').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const ruby = [
    `s = Storages::Storage.find_by(name: '${name}') || Storages::Storage.first`,
    `raise 'No file storage found' unless s`,
    `c = OAuthClient.find_by(integration: s)`,
    `raise "No OAuthClient for storage #{s.name}" unless c`,
    `puts({ clientId: c.client_id, clientSecret: c.client_secret }.to_json)`,
  ].join('; ');

  try {
    const stdout = await railsRunner(ruby, options);
    const line = stdout
      .trim()
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('{'))
      .pop();
    if (!line) {
      throw new Error(`No JSON credentials in rails output: ${stdout.slice(0, 300)}`);
    }
    const parsed = JSON.parse(line) as StorageOauthClientCredentials;
    if (!parsed.clientId || !parsed.clientSecret) {
      throw new Error(`Incomplete OAuth credentials: ${line}`);
    }
    logInfo('Loaded Nextcloud storage OAuth client id for re-enter (%s…)', parsed.clientId.slice(0, 8));
    return parsed;
  } catch (error: unknown) {
    throw new Error(
      `Failed to load storage OAuth credentials: ${getErrorMessage(error)}`,
    );
  }
}

/**
 * Recreate the NC→OP OAuth client via integration_openproject `POST …/nc-oauth`
 * (returns plaintext secret once). Caller must already be NC admin on this page.
 * Use when kubectl/rails cannot read OP's stored oauth_clients secret (CI/Docker).
 */
export async function recreateNextcloudOpenProjectOauthClientCredentials(
  page: Page,
): Promise<StorageOauthClientCredentials> {
  const hosts = resolveHosts(resolveEnvName());
  await page.goto(`https://${hosts.nextcloud}/index.php/settings/admin/openproject`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForURL(/settings\/admin\/openproject/, { timeout: 20_000 });

  const payload = await page.evaluate(async () => {
    const token =
      (document.querySelector('head') as HTMLElement | null)?.dataset?.requesttoken ||
      (window as unknown as { OC?: { requestToken?: string } }).OC?.requestToken ||
      '';
    const res = await fetch('/index.php/apps/integration_openproject/nc-oauth', {
      method: 'POST',
      headers: {
        requesttoken: token,
        Accept: 'application/json',
      },
      credentials: 'same-origin',
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`nc-oauth failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as Record<string, string>;
  });

  const clientId = payload.nextcloud_client_id;
  const clientSecret = payload.nextcloud_client_secret;
  if (!clientId || !clientSecret) {
    throw new Error(`nc-oauth response missing credentials: ${JSON.stringify(payload)}`);
  }
  logInfo('Recreated NC OAuth client for OP storage (%s…)', clientId.slice(0, 8));
  return { clientId, clientSecret };
}

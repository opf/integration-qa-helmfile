import { createHash } from 'node:crypto';
import { ADMIN_USER, ALICE_USER, NC_ADMIN_USER, OLIVER_OAUTH_USER } from './test-users';
import { getErrorMessage } from './error-utils';
import { resolveEnvName, resolveHosts } from './env-hosts';
import { resolveHostname } from './url-helpers';
import { tlsFetch } from './tls-dispatcher';
import { logInfo, logWarn } from './logger';
import { testConfig } from './config';
import type { TestUser } from './test-users';

const OPENPROJECT_NC_GROUP = 'OpenProject';
const KC_REALM = process.env.E2E_KC_REALM || 'opnc';
const KC_NC_CLIENT_ID = process.env.E2E_KC_NC_CLIENT_ID || 'nextcloud';
let cachedNcClientSecret: string | undefined;

interface KeycloakTokenResponse {
  access_token?: string;
}

interface KeycloakClient {
  id?: string;
  clientId?: string;
  directAccessGrantsEnabled?: boolean;
}

interface NextcloudUserResponse {
  ocs?: {
    meta?: {
      status?: string;
      statuscode?: number;
    };
    data?: {
      id?: string | number;
      userid?: string | number;
      'display-name'?: string;
    };
  };
}

async function getKeycloakAdminToken(kcHost: string): Promise<string> {
  const response = await tlsFetch(
    `https://${kcHost}/realms/master/protocol/openid-connect/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: ADMIN_USER.username,
        password: ADMIN_USER.password
      }).toString()
    }
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Keycloak admin token failed: HTTP ${response.status} ${response.statusText} - ${text}`
    );
  }
  const data = (await response.json()) as KeycloakTokenResponse;
  if (!data.access_token) {
    throw new Error('Keycloak token response missing access_token');
  }
  return data.access_token;
}

async function findKeycloakRealmUserId(
  kcHost: string,
  adminToken: string,
  username: string,
): Promise<string | undefined> {
  const response = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/users?username=${encodeURIComponent(username)}&exact=true`,
    { headers: { authorization: `Bearer ${adminToken}` } },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Keycloak user lookup failed for ${username}: HTTP ${response.status} ${response.statusText} - ${text}`,
    );
  }
  const users = (await response.json()) as Array<{ id?: string }>;
  return users[0]?.id;
}

/**
 * Idempotently create a Keycloak realm user for SSO E2E.
 * Existing users keep their id; password is reset to the current test password.
 */
export async function ensureKeycloakRealmUser(user: TestUser): Promise<void> {
  const hosts = resolveHosts(resolveEnvName());
  const kcHost = hosts.keycloak;
  const adminToken = await getKeycloakAdminToken(kcHost);
  const auth = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
  let userId = await findKeycloakRealmUserId(kcHost, adminToken, user.username);

  if (!userId) {
    const createResponse = await tlsFetch(`https://${kcHost}/admin/realms/${KC_REALM}/users`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        username: user.username,
        firstName: user.firstName ?? user.username,
        lastName: user.lastName ?? 'User',
        email: user.email ?? `${user.username}@example.com`,
        emailVerified: true,
        enabled: true,
        credentials: [{ type: 'password', value: user.password, temporary: false }],
      }),
    });
    if (!createResponse.ok && createResponse.status !== 409) {
      const text = await createResponse.text();
      throw new Error(
        `Keycloak user create failed for ${user.username}: HTTP ${createResponse.status} ${createResponse.statusText} - ${text}`,
      );
    }
    userId = await findKeycloakRealmUserId(kcHost, adminToken, user.username);
    if (!userId) {
      throw new Error(`Keycloak user ${user.username} was not found after create`);
    }
    logInfo('Ensured Keycloak user %s', user.username);
  }

  const resetResponse = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/users/${userId}/reset-password`,
    {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ type: 'password', value: user.password, temporary: false }),
    },
  );
  if (!resetResponse.ok) {
    const text = await resetResponse.text();
    throw new Error(
      `Keycloak password reset failed for ${user.username}: HTTP ${resetResponse.status} ${resetResponse.statusText} - ${text}`,
    );
  }
}

interface KeycloakProtocolMapper {
  id?: string;
  name?: string;
  protocol?: string;
  protocolMapper?: string;
  config?: Record<string, string>;
}

async function getNextcloudKeycloakClientId(
  kcHost: string,
  kcAdminToken: string,
): Promise<string> {
  const clientsResponse = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/clients?clientId=${encodeURIComponent(KC_NC_CLIENT_ID)}`,
    {
      headers: { authorization: `Bearer ${kcAdminToken}` },
    },
  );
  if (!clientsResponse.ok) {
    throw new Error(
      `Keycloak list clients failed: HTTP ${clientsResponse.status} ${clientsResponse.statusText}`,
    );
  }
  const clients = (await clientsResponse.json()) as KeycloakClient[];
  const ncClient = clients.find((c) => c.clientId === KC_NC_CLIENT_ID);
  if (!ncClient?.id) {
    throw new Error(
      `Keycloak client '${KC_NC_CLIENT_ID}' not found in realm '${KC_REALM}'`,
    );
  }
  return ncClient.id;
}

/**
 * E2E WebDAV harness needs ROPC on the nextcloud client and `aud=nextcloud` on its tokens
 * (NC user_oidc rejects azp-only tokens). keycloak.sh provisions both; this only checks.
 */
async function assertNextcloudRopcAudience(
  kcHost: string,
  kcAdminToken: string,
  clientUuid: string,
): Promise<void> {
  const clientResponse = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/clients/${clientUuid}`,
    { headers: { authorization: `Bearer ${kcAdminToken}` } },
  );
  if (!clientResponse.ok) {
    throw new Error(
      `Keycloak get client failed: HTTP ${clientResponse.status} ${clientResponse.statusText}`,
    );
  }
  const client = (await clientResponse.json()) as KeycloakClient;
  if (client.directAccessGrantsEnabled !== true) {
    throw new Error(
      `Keycloak client '${KC_NC_CLIENT_ID}' has direct access grants disabled (keycloak.sh must enable them)`,
    );
  }
  const mappersResponse = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/clients/${clientUuid}/protocol-mappers/models`,
    { headers: { authorization: `Bearer ${kcAdminToken}` } },
  );
  if (!mappersResponse.ok) {
    throw new Error(
      `Keycloak list protocol mappers failed: HTTP ${mappersResponse.status} ${mappersResponse.statusText}`,
    );
  }
  const mappers = (await mappersResponse.json()) as KeycloakProtocolMapper[];
  const hasAudience = mappers.some(
    (m) =>
      m.protocolMapper === 'oidc-audience-mapper' &&
      (m.config?.['included.client.audience'] === KC_NC_CLIENT_ID ||
        m.name === 'audience-nextcloud'),
  );
  if (!hasAudience) {
    throw new Error(
      `Keycloak client '${KC_NC_CLIENT_ID}' has no nextcloud audience mapper (keycloak.sh must add it)`,
    );
  }
}

async function resolveNextcloudClientSecret(kcHost: string): Promise<string> {
  const fromEnv = process.env.E2E_KC_NC_CLIENT_SECRET;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv;
  }
  if (cachedNcClientSecret) {
    return cachedNcClientSecret;
  }
  const adminToken = await getKeycloakAdminToken(kcHost);
  const clientUuid = await getNextcloudKeycloakClientId(kcHost, adminToken);
  const secretResponse = await tlsFetch(
    `https://${kcHost}/admin/realms/${KC_REALM}/clients/${clientUuid}/client-secret`,
    { headers: { authorization: `Bearer ${adminToken}` } },
  );
  if (!secretResponse.ok) {
    throw new Error(
      `Keycloak client-secret fetch failed: HTTP ${secretResponse.status} ${secretResponse.statusText}`,
    );
  }
  const body = (await secretResponse.json()) as { value?: string };
  if (!body.value) {
    throw new Error('Keycloak client-secret response missing value');
  }
  cachedNcClientSecret = body.value;
  return cachedNcClientSecret;
}

async function getKeycloakTokenForUser(
  kcHost: string,
  user: TestUser
): Promise<string> {
  const clientSecret = await resolveNextcloudClientSecret(kcHost);
  const response = await tlsFetch(
    `https://${kcHost}/realms/${KC_REALM}/protocol/openid-connect/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: KC_NC_CLIENT_ID,
        client_secret: clientSecret,
        username: user.username,
        password: user.password,
        scope: 'openid profile email',
      }).toString()
    }
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Keycloak token for user ${user.username} failed: HTTP ${response.status} ${response.statusText} - ${text}`
    );
  }
  const data = (await response.json()) as KeycloakTokenResponse;
  if (!data.access_token) {
    throw new Error('Keycloak token response missing access_token');
  }
  return data.access_token;
}

function extractNextcloudUserId(data: NextcloudUserResponse): string | undefined {
  const raw = data.ocs?.data?.id ?? data.ocs?.data?.userid;
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  return String(raw);
}

/**
 * Resolve the WebDAV path user segment for a Nextcloud account.
 * Prefer OCS /cloud/user id (OIDC users are often hashed ids, not Keycloak usernames).
 * Retries briefly: OCS can lag right after first SSO login.
 */
async function resolveNextcloudUserId(
  ncHost: string,
  authorization: string,
  fallbackUsername: string
): Promise<string> {
  const maxAttempts = 6;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await tlsFetch(
      `https://${ncHost}/ocs/v1.php/cloud/user?format=json`,
      {
        headers: {
          authorization,
          'OCS-APIRequest': 'true',
          accept: 'application/json'
        }
      }
    );
    if (!response.ok) {
      const text = await response.text();
      logWarn(
        'Nextcloud user resolution failed (HTTP %s) attempt %s/%s: %s',
        response.status,
        attempt,
        maxAttempts,
        text
      );
    } else {
      try {
        const data = (await response.json()) as NextcloudUserResponse;
        const statusCode = data.ocs?.meta?.statuscode;
        const userId = extractNextcloudUserId(data);
        if (userId && (statusCode === undefined || statusCode === 100)) {
          return userId;
        }
        logWarn(
          'Nextcloud user response missing id (ocs statuscode=%s) attempt %s/%s',
          statusCode,
          attempt,
          maxAttempts
        );
      } catch (error: unknown) {
        logWarn(
          'Nextcloud user response was not JSON attempt %s/%s: %s',
          attempt,
          maxAttempts,
          getErrorMessage(error)
        );
      }
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }

  logWarn(
    'Nextcloud user resolution exhausted retries; falling back to username %s',
    fallbackUsername
  );
  return fallbackUsername;
}

function encodeWebDavPath(segment: string): string {
  return encodeURIComponent(segment).replace(/!/g, '%21');
}

function buildWebDavUrl(ncHost: string, userId: string, filePath: string): string {
  const encodedPath = filePath
    .split('/')
    .filter(Boolean)
    .map(encodeWebDavPath)
    .join('/');
  return `https://${ncHost}/remote.php/dav/files/${encodeURIComponent(userId)}/${encodedPath}`;
}

/**
 * user_oidc uniqueUid: sha256("{providerId}_0_{keycloakSub}").
 * Used when OCS search cannot match (email/displayname unset on hashed accounts).
 */
async function resolveNextcloudUserIdViaKeycloakSub(
  user: TestUser,
  admin: TestUser = NC_ADMIN_USER,
): Promise<string | undefined> {
  const hosts = resolveHosts(resolveEnvName());
  const ncHost = resolveHostname(hosts.nextcloud) || hosts.nextcloud;
  const auth = `Basic ${buildNextcloudBasicAuth(admin)}`;

  try {
    const kcAdminToken = await getKeycloakAdminToken(hosts.keycloak);
    const usersResponse = await tlsFetch(
      `https://${hosts.keycloak}/admin/realms/${KC_REALM}/users?username=${encodeURIComponent(user.username)}&exact=true`,
      { headers: { authorization: `Bearer ${kcAdminToken}` } },
    );
    if (!usersResponse.ok) {
      return undefined;
    }
    const kcUsers = (await usersResponse.json()) as Array<{ id?: string }>;
    const sub = kcUsers[0]?.id;
    if (!sub) {
      return undefined;
    }

    // Provider id is usually 1; probe a few ids in case of re-create.
    for (const providerId of [1, 2, 3]) {
      const hashed = createHash('sha256').update(`${providerId}_0_${sub}`).digest('hex');
      const response = await tlsFetch(
        `https://${ncHost}/ocs/v1.php/cloud/users/${encodeURIComponent(hashed)}?format=json`,
        {
          headers: {
            authorization: auth,
            'OCS-APIRequest': 'true',
            accept: 'application/json',
          },
        },
      );
      if (!response.ok) {
        continue;
      }
      const data = (await response.json()) as { ocs?: { meta?: { statuscode?: number } } };
      if (data.ocs?.meta?.statuscode === 100) {
        return hashed;
      }
    }
  } catch (error: unknown) {
    logWarn(
      'Keycloak-sub NC userid resolve failed for %s: %s',
      user.username,
      getErrorMessage(error),
    );
  }
  return undefined;
}

/**
 * Resolve a Nextcloud userid via admin OCS (OIDC/JIT users are often hashed ids).
 * Prefers Keycloak sub → uniqueUid hash; falls back to email/displayname search.
 */
async function resolveNextcloudUserIdViaAdmin(
  user: TestUser,
  admin: TestUser = NC_ADMIN_USER,
): Promise<string> {
  const viaSub = await resolveNextcloudUserIdViaKeycloakSub(user, admin);
  if (viaSub) {
    return viaSub;
  }

  const hosts = resolveHosts(resolveEnvName());
  const ncHost = resolveHostname(hosts.nextcloud) || hosts.nextcloud;
  const auth = `Basic ${buildNextcloudBasicAuth(admin)}`;
  const displayName = [user.firstName, user.lastName].filter(Boolean).join(' ');

  const searchTerms = [
    user.email,
    user.username,
    user.firstName,
    user.lastName,
    displayName,
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);

  const candidateIds = new Set<string>();
  for (const term of searchTerms) {
    const searchResponse = await tlsFetch(
      `https://${ncHost}/ocs/v1.php/cloud/users?search=${encodeURIComponent(term)}&format=json`,
      {
        headers: {
          authorization: auth,
          'OCS-APIRequest': 'true',
          accept: 'application/json',
        },
      },
    );
    if (!searchResponse.ok) {
      continue;
    }
    try {
      const data = (await searchResponse.json()) as {
        ocs?: { data?: { users?: string[] } | string[] };
      };
      const raw = data.ocs?.data;
      const users = Array.isArray(raw) ? raw : raw?.users ?? [];
      for (const id of users) {
        candidateIds.add(id);
      }
    } catch (error: unknown) {
      logWarn(
        'Nextcloud admin user search for %s was not JSON: %s',
        term,
        getErrorMessage(error),
      );
    }
  }

  for (const candidate of candidateIds) {
    const response = await tlsFetch(
      `https://${ncHost}/ocs/v1.php/cloud/users/${encodeURIComponent(candidate)}?format=json`,
      {
        headers: {
          authorization: auth,
          'OCS-APIRequest': 'true',
          accept: 'application/json',
        },
      },
    );
    if (!response.ok) {
      continue;
    }
    try {
      const data = (await response.json()) as {
        ocs?: {
          meta?: { statuscode?: number };
          data?: {
            id?: string;
            email?: string | null;
            displayname?: string;
            'display-name'?: string;
          };
        };
      };
      if (data.ocs?.meta?.statuscode !== undefined && data.ocs.meta.statuscode !== 100) {
        continue;
      }
      const detail = data.ocs?.data;
      const id = detail?.id ? String(detail.id) : candidate;
      const email = detail?.email ?? undefined;
      const name = detail?.displayname || detail?.['display-name'] || '';
      if (
        id === user.username ||
        (user.email && email === user.email) ||
        (displayName && name === displayName)
      ) {
        return id;
      }
    } catch (error: unknown) {
      logWarn(
        'Nextcloud admin user detail for %s was not JSON: %s',
        candidate,
        getErrorMessage(error),
      );
    }
  }

  throw new Error(
    `Could not resolve Nextcloud userid for '${user.username}' via admin OCS`,
  );
}

async function withWebDavAuth(
  user: TestUser
): Promise<{ ncHost: string; userId: string; authorization: string }> {
  const hosts = resolveHosts(resolveEnvName());
  const ncHost = hosts.nextcloud;

  if (testConfig.setupMethod === 'oauth2') {
    const authorization = `Basic ${buildNextcloudBasicAuth(user)}`;
    const userId = await resolveNextcloudUserId(ncHost, authorization, user.username);
    return { ncHost, userId, authorization };
  }

  // SSO: Keycloak ROPC Bearer (keycloak.sh provisions direct access grants + audience mapper).
  const authorization = `Bearer ${await getKeycloakTokenForUser(hosts.keycloak, user)}`;
  const host = resolveHostname(ncHost) || ncHost;
  const probe = await tlsFetch(`https://${host}/ocs/v1.php/cloud/user?format=json`, {
    headers: {
      authorization,
      'OCS-APIRequest': 'true',
      accept: 'application/json',
    },
  });
  if (probe.ok) {
    const data = (await probe.json()) as NextcloudUserResponse;
    const userId = extractNextcloudUserId(data) || user.username;
    return { ncHost, userId, authorization };
  }

  // First-login skeleton lock can make /cloud/user fail briefly; still prefer hashed id for ACL.
  const text = await probe.text();
  logWarn(
    'Nextcloud Bearer /cloud/user failed for %s (HTTP %s): %s; resolving userid via admin',
    user.username,
    probe.status,
    text.slice(0, 200),
  );
  const userId = await resolveNextcloudUserIdViaAdmin(user);
  return { ncHost, userId, authorization };
}

async function fileExists(
  ncHost: string,
  userId: string,
  filePath: string,
  authorization: string
): Promise<boolean> {
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, filePath), {
    method: 'HEAD',
    headers: { authorization }
  });
  return response.ok;
}

async function webDavHeadStatus(
  ncHost: string,
  userId: string,
  filePath: string,
  authorization: string,
): Promise<number> {
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, filePath), {
    method: 'HEAD',
    headers: { authorization },
  });
  return response.status;
}

/** Child folder names under a WebDAV path (Depth: 1). */
export async function listNextcloudChildFolderNames(
  folderPath: string,
  user: TestUser,
): Promise<string[]> {
  const { ncHost, userId, authorization } = await withWebDavAuth(user);
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, folderPath), {
    method: 'PROPFIND',
    headers: {
      authorization,
      Depth: '1',
      'content-type': 'application/xml',
    },
    body:
      '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Nextcloud WebDAV PROPFIND failed for ${folderPath}: HTTP ${response.status} ${response.statusText} - ${text}`,
    );
  }
  const xml = await response.text();
  const hrefs = [...xml.matchAll(/<(?:[\w]+:)?href>([^<]+)<\/(?:[\w]+:)?href>/gi)].map((match) =>
    decodeURIComponent(match[1]),
  );
  const prefix = `/remote.php/dav/files/${userId}/${folderPath}`.replace(/\/+$/, '');
  const names: string[] = [];
  for (const href of hrefs) {
    const pathOnly = href.replace(/^https?:\/\/[^/]+/, '').replace(/\/+$/, '');
    if (pathOnly === prefix || !pathOnly.startsWith(`${prefix}/`)) continue;
    const rest = pathOnly.slice(prefix.length + 1);
    if (rest && !rest.includes('/')) names.push(rest);
  }
  return names;
}

async function deleteFile(
  ncHost: string,
  userId: string,
  filePath: string,
  authorization: string
): Promise<void> {
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, filePath), {
    method: 'DELETE',
    headers: { authorization }
  });
  if (response.status !== 204 && response.status !== 404) {
    const text = await response.text();
    throw new Error(
      `Nextcloud WebDAV DELETE failed: HTTP ${response.status} ${response.statusText} - ${text}`
    );
  }
}

async function createFolder(
  ncHost: string,
  userId: string,
  folderPath: string,
  authorization: string
): Promise<void> {
  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await tlsFetch(buildWebDavUrl(ncHost, userId, folderPath), {
      method: 'MKCOL',
      headers: { authorization }
    });
    // 201 created; 405 already exists (WebDAV)
    if (response.status === 201 || response.status === 405 || response.status === 301) {
      return;
    }
    if (response.status === 409 && (await fileExists(ncHost, userId, folderPath, authorization))) {
      return;
    }
    // Transient Nextcloud lock / startup races
    if ((response.status === 503 || response.status === 502) && attempt < maxAttempts) {
      const text = await response.text();
      logWarn(
        'Nextcloud WebDAV MKCOL transient HTTP %s for %s (attempt %s/%s): %s',
        response.status,
        folderPath,
        attempt,
        maxAttempts,
        text.slice(0, 200)
      );
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      continue;
    }
    const text = await response.text();
    throw new Error(
      `Nextcloud WebDAV MKCOL failed for '${folderPath}': HTTP ${response.status} ${response.statusText} - ${text}`
    );
  }
}

async function putFile(
  ncHost: string,
  userId: string,
  filePath: string,
  content: string | Buffer,
  authorization: string
): Promise<void> {
  const body =
    typeof content === 'string' ? content : new Uint8Array(content);
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, filePath), {
    method: 'PUT',
    headers: {
      authorization,
      'content-type': 'text/markdown',
    },
    body: body as import('undici').RequestInit['body'],
  });
  if (response.status !== 201 && response.status !== 204) {
    const text = await response.text();
    throw new Error(
      `Nextcloud WebDAV PUT failed for '${filePath}': HTTP ${response.status} ${response.statusText} - ${text}`
    );
  }
}

function buildNextcloudBasicAuth(user: TestUser): string {
  return Buffer.from(`${user.username}:${user.password}`).toString('base64');
}

/**
 * True when the NC user's stored OpenProject OAuth token can call integration APIs.
 * Returns false on 401/other errors so callers fall back to the personal-settings UI connect.
 * (Basic-auth alone does not always unlock the token; treat false as "unknown / reconnect".)
 */
export async function isNextcloudUserConnectedToOpenProject(user: TestUser): Promise<boolean> {
  const hosts = resolveHosts(resolveEnvName());
  const auth = `Basic ${buildNextcloudBasicAuth(user)}`;
  try {
    const response = await tlsFetch(
      `https://${hosts.nextcloud}/ocs/v2.php/apps/integration_openproject/api/v1/projects`,
      {
        method: 'GET',
        headers: {
          authorization: auth,
          'OCS-APIRequest': 'true',
          Accept: 'application/json',
        },
      },
    );
    if (response.ok) {
      return true;
    }
    logInfo(
      'NC→OP connection probe for %s returned HTTP %s (will use UI connect if needed)',
      user.username,
      response.status,
    );
    return false;
  } catch (error: unknown) {
    logWarn(
      'NC→OP connection probe failed for %s: %s',
      user.username,
      getErrorMessage(error),
    );
    return false;
  }
}

interface NextcloudOcsMeta {
  status?: string;
  statuscode?: number;
  message?: string;
}

/**
 * Idempotently create a local Nextcloud user via OCS users API (admin basic auth).
 * Returns true when a new user was created; false when the user already existed.
 */
export async function ensureNextcloudLocalUser(
  user: TestUser,
  admin: TestUser = NC_ADMIN_USER
): Promise<{ created: boolean }> {
  const hosts = resolveHosts(resolveEnvName());
  const ncHost = hosts.nextcloud;
  const auth = buildNextcloudBasicAuth(admin);
  const displayName =
    [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username;
  const email = user.email ?? `${user.username}@example.com`;

  const getResponse = await tlsFetch(
    `https://${ncHost}/ocs/v1.php/cloud/users/${encodeURIComponent(user.username)}?format=json`,
    {
      headers: {
        authorization: `Basic ${auth}`,
        'OCS-APIRequest': 'true',
        accept: 'application/json',
      },
    }
  );

  if (getResponse.ok) {
    const existing = (await getResponse.json()) as { ocs?: { meta?: NextcloudOcsMeta } };
    if (existing.ocs?.meta?.statuscode === 100) {
      logInfo('Nextcloud user already exists: %s', user.username);
      return { created: false };
    }
  }

  const body = new URLSearchParams({
    userid: user.username,
    password: user.password,
    displayName,
    email,
  });

  const createResponse = await tlsFetch(
    `https://${ncHost}/ocs/v1.php/cloud/users?format=json`,
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${auth}`,
        'OCS-APIRequest': 'true',
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    }
  );

  const createText = await createResponse.text();
  let statusCode: number | undefined;
  try {
    const data = JSON.parse(createText) as { ocs?: { meta?: NextcloudOcsMeta } };
    statusCode = data.ocs?.meta?.statuscode;
  } catch (error: unknown) {
    logWarn('Nextcloud create-user response was not JSON: %s', getErrorMessage(error));
  }

  // 100 = success; 102 = user already exists
  if (statusCode === 100) {
    logInfo('Created Nextcloud user: %s', user.username);
    return { created: true };
  }
  if (statusCode === 102) {
    logInfo('Nextcloud user already exists: %s', user.username);
    return { created: false };
  }

  throw new Error(
    `Nextcloud OCS create user failed for '${user.username}': HTTP ${createResponse.status} statuscode=${statusCode} - ${createText}`
  );
}

/**
 * Poll until the AMPF project folder is visible to the user via WebDAV (member sync settled).
 */
export async function waitForAmpfFolderVisibleToUser(
  user: TestUser,
  options: {
    projectFolder?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<void> {
  const projectFolder = options.projectFolder;
  if (!projectFolder) {
    throw new Error('waitForAmpfFolderVisibleToUser requires projectFolder');
  }
  const timeoutMs = options.timeoutMs ?? 300_000;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  const projectPath = `${OPENPROJECT_NC_GROUP}/${projectFolder}`;
  let lastProbe = 'no probe yet';
  let lastProbeKey = '';

  while (Date.now() < deadline) {
    try {
      const { ncHost, userId, authorization } = await withWebDavAuth(user);
      const folderStatus = await webDavHeadStatus(ncHost, userId, projectPath, authorization);
      const groupStatus = await webDavHeadStatus(
        ncHost,
        userId,
        OPENPROJECT_NC_GROUP,
        authorization,
      );
      lastProbe = `userId=${userId} OpenProject=${groupStatus} ${projectPath}=${folderStatus}`;
      if (folderStatus >= 200 && folderStatus < 300) {
        logInfo('AMPF folder visible to %s at %s (%s)', user.username, projectPath, lastProbe);
        return;
      }
      if (lastProbe !== lastProbeKey) {
        logWarn('AMPF visibility probe %s: %s', user.username, lastProbe);
        lastProbeKey = lastProbe;
      }
      // Team Folder mount may appear before the nested project folder.
      if (groupStatus >= 200 && groupStatus < 300) {
        logInfo(
          'AMPF Team Folder mount visible to %s; waiting for project folder %s',
          user.username,
          projectFolder,
        );
      }
    } catch (error: unknown) {
      lastProbe = `probe error: ${getErrorMessage(error)}`;
      logWarn(
        'AMPF visibility probe for %s failed: %s',
        user.username,
        getErrorMessage(error),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  const dump = await dumpAmpfVisibilityTimeout(user, projectPath);
  throw new Error(
    `Timed out waiting for AMPF folder '${projectPath}' to become visible to '${user.username}' (${lastProbe}; ${dump})`,
  );
}

async function listAmpfDumpNames(folderPath: string, user: TestUser): Promise<string> {
  try {
    const names = await listNextcloudChildFolderNames(folderPath, user);
    return names.length > 0 ? names.join(', ') : '(empty)';
  } catch (error: unknown) {
    return `list failed: ${getErrorMessage(error)}`;
  }
}

async function nextcloudGroupsForUserId(userId: string): Promise<string> {
  const hosts = resolveHosts(resolveEnvName());
  const ncHost = resolveHostname(hosts.nextcloud) || hosts.nextcloud;
  const response = await tlsFetch(
    `https://${ncHost}/ocs/v1.php/cloud/users/${encodeURIComponent(userId)}/groups?format=json`,
    {
      headers: {
        authorization: `Basic ${buildNextcloudBasicAuth(NC_ADMIN_USER)}`,
        'OCS-APIRequest': 'true',
        accept: 'application/json',
      },
    },
  );
  const text = await response.text();
  if (!response.ok) {
    return `groups HTTP ${response.status}: ${text.slice(0, 200)}`;
  }
  try {
    const data = JSON.parse(text) as { ocs?: { data?: { groups?: string[] } } };
    const groups = data.ocs?.data?.groups ?? [];
    return groups.length > 0 ? groups.join(', ') : '(none)';
  } catch (error: unknown) {
    return `groups parse failed: ${getErrorMessage(error)}`;
  }
}

async function dumpAmpfVisibilityTimeout(user: TestUser, projectPath: string): Promise<string> {
  const seedUser = testConfig.setupMethod === 'oauth2' ? OLIVER_OAUTH_USER : ALICE_USER;
  const parts: string[] = [];
  try {
    const { userId } = await withWebDavAuth(user);
    parts.push(`ncGroups=${await nextcloudGroupsForUserId(userId)}`);
  } catch (error: unknown) {
    parts.push(`ncGroups failed: ${getErrorMessage(error)}`);
  }
  parts.push(`${user.username} root=[${await listAmpfDumpNames('', user)}]`);
  parts.push(`${user.username} OpenProject=[${await listAmpfDumpNames(OPENPROJECT_NC_GROUP, user)}]`);
  parts.push(`${seedUser.username} OpenProject=[${await listAmpfDumpNames(OPENPROJECT_NC_GROUP, seedUser)}]`);
  parts.push(`wanted=${projectPath}`);
  const dump = parts.join('; ');
  logWarn('AMPF visibility timeout dump for %s: %s', user.username, dump);
  return dump;
}

/**
 * Poll until the AMPF project folder is no longer visible to the user via WebDAV
 * (member-removal / ACL revoke sync settled).
 */
export async function waitForAmpfFolderHiddenFromUser(
  user: TestUser,
  options: {
    projectFolder?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<void> {
  const projectFolder = options.projectFolder;
  if (!projectFolder) {
    throw new Error('waitForAmpfFolderHiddenFromUser requires projectFolder');
  }
  const timeoutMs = options.timeoutMs ?? 300_000;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  const projectPath = `${OPENPROJECT_NC_GROUP}/${projectFolder}`;
  let lastProbe = 'no probe yet';

  while (Date.now() < deadline) {
    try {
      const { ncHost, userId, authorization } = await withWebDavAuth(user);
      const status = await webDavHeadStatus(ncHost, userId, projectPath, authorization);
      lastProbe = `userId=${userId} ${projectPath}=${status}`;
      // Only a missing folder counts as hidden. 401/5xx mean the probe failed.
      if (status === 404 || status === 403) {
        logInfo('AMPF folder hidden from %s at %s (%s)', user.username, projectPath, lastProbe);
        return;
      }
    } catch (error: unknown) {
      lastProbe = `probe error: ${getErrorMessage(error)}`;
      logWarn(
        'AMPF hiddenness probe for %s failed: %s',
        user.username,
        getErrorMessage(error),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for AMPF folder '${projectPath}' to become hidden from '${user.username}' (${lastProbe})`,
  );
}

/**
 * Verify the Keycloak nextcloud client supports the E2E WebDAV ROPC flow
 * (provisioned by keycloak.sh; tests never mutate the IdP).
 */
export async function verifyKeycloakNextcloudRopc(): Promise<void> {
  const hosts = resolveHosts(resolveEnvName());
  const kcHost = hosts.keycloak;
  const adminToken = await getKeycloakAdminToken(kcHost);
  const clientUuid = await getNextcloudKeycloakClientId(kcHost, adminToken);
  await assertNextcloudRopcAudience(kcHost, adminToken, clientUuid);
}

/**
 * Delete a file in a user's Nextcloud WebDAV space.
 * Uses Keycloak OIDC token (requires directAccessGrantsEnabled on the nextcloud client).
 * Checks if file exists before attempting deletion to reduce error spam.
 * Retries on HTTP 423 (locked) — e.g. Text/Office viewer still holding the file.
 */
export async function deleteNextcloudFile(
  filePath: string,
  user: TestUser
): Promise<void> {
  const { ncHost, userId, authorization } = await withWebDavAuth(user);

  // Check if file exists before attempting deletion (idempotency check)
  const exists = await fileExists(ncHost, userId, filePath, authorization);
  if (!exists) {
    logInfo('File not found (already deleted or never existed): %s', filePath);
    return;
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await deleteFile(ncHost, userId, filePath, authorization);
      return;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const locked = /HTTP 423/.test(message);
      if (!locked || attempt === maxAttempts) {
        throw error;
      }
      logInfo(
        'Nextcloud file locked (423) on delete attempt %s/%s for %s; retrying',
        attempt,
        maxAttempts,
        filePath,
      );
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

/**
 * Ensure a WebDAV folder exists (idempotent MKCOL).
 * Path is relative to the user's files root, e.g. `OpenProject/Demo project (1)/R&D`.
 */
export async function ensureNextcloudFolder(
  folderPath: string,
  user: TestUser
): Promise<void> {
  const { ncHost, userId, authorization } = await withWebDavAuth(user);
  if (await fileExists(ncHost, userId, folderPath, authorization)) {
    logInfo('Nextcloud folder already exists: %s', folderPath);
    return;
  }
  // MKCOL is not recursive; create each segment so AMPF seeds work when only OpenProject/ exists.
  const segments = folderPath.split('/').filter(Boolean);
  let current = '';
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    if (await fileExists(ncHost, userId, current, authorization)) {
      continue;
    }
    await createFolder(ncHost, userId, current, authorization);
  }
  logInfo('Created Nextcloud folder: %s', folderPath);
}

/**
 * Upload (create or overwrite) a file via WebDAV PUT.
 * Path is relative to the user's files root.
 */
export async function uploadNextcloudFile(
  filePath: string,
  content: string | Buffer,
  user: TestUser
): Promise<void> {
  const { ncHost, userId, authorization } = await withWebDavAuth(user);
  await putFile(ncHost, userId, filePath, content, authorization);
  logInfo('Uploaded Nextcloud file: %s', filePath);
}

/**
 * Download a Nextcloud file as UTF-8 text via WebDAV GET.
 * Prefer this over OP Files-tab download when storage OAuth direct-download links are flaky (oauth2).
 */
export async function downloadNextcloudFileText(
  filePath: string,
  user: TestUser
): Promise<string> {
  const { ncHost, userId, authorization } = await withWebDavAuth(user);
  const response = await tlsFetch(buildWebDavUrl(ncHost, userId, filePath), {
    method: 'GET',
    headers: { authorization },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Nextcloud WebDAV GET failed for '${filePath}': HTTP ${response.status} ${response.statusText} - ${text}`,
    );
  }
  return response.text();
}

export interface SeedAmpfFolderWithFileOptions {
  projectFolder: string;
  /** Omit to seed the file directly under the AMPF project folder. */
  folderName?: string;
  fileName: string;
  user: TestUser;
  content?: string | Buffer;
}

/**
 * Idempotently seed `OpenProject/<projectFolder>[/<folderName>]/<fileName>` via WebDAV.
 * Leaves the folder and file in place for re-runs (no UI folder creation).
 * Retries when AMPF ACLs / groupfolders mounts lag after project-folder provisioning.
 */
export async function seedAmpfFolderWithFile(
  options: SeedAmpfFolderWithFileOptions
): Promise<void> {
  const {
    projectFolder,
    folderName,
    fileName,
    user,
    content = `# ${fileName}\nSeeded for E2E file-picker navigation.\n`
  } = options;
  const folderPath = folderName
    ? `OpenProject/${projectFolder}/${folderName}`
    : `OpenProject/${projectFolder}`;
  const filePath = `${folderPath}/${fileName}`;
  const maxAttempts = 8;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await ensureNextcloudFolder(folderPath, user);
      await uploadNextcloudFile(filePath, content, user);
      return;
    } catch (error: unknown) {
      lastError = error;
      const message = getErrorMessage(error);
      const retryable =
        message.includes('HTTP 404') ||
        message.includes('HTTP 409') ||
        message.includes('HTTP 503') ||
        message.includes('Parent node does not exist') ||
        message.includes('LockedException');
      if (!retryable || attempt === maxAttempts) {
        break;
      }
      logWarn(
        'AMPF WebDAV seed attempt %s/%s failed (%s); retrying after OP/NC ACL settle',
        attempt,
        maxAttempts,
        message.slice(0, 180)
      );
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to seed AMPF path ${filePath}`);
}

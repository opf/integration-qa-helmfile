import { testConfig } from './config';
import { ADMIN_USER, type TestUser } from './test-users';
import { logInfo } from './logger';
import { tlsFetch } from './tls-dispatcher';

interface OpenProjectApiUser {
  id: number;
  login: string;
  email?: string;
  admin: boolean;
}

interface UsersCollection {
  _type: string;
  total: number;
  count: number;
  pageSize: number;
  offset: number;
  _embedded?: {
    elements?: OpenProjectApiUser[];
  };
}

export interface OpenProjectApiProject {
  id: number;
  identifier: string;
  name: string;
}

interface ProjectsCollection {
  _type: string;
  total: number;
  count: number;
  pageSize: number;
  offset: number;
  _embedded?: {
    elements?: OpenProjectApiProject[];
  };
}

export interface OpenProjectApiStorage {
  id: number;
  name: string;
  _links: {
    self: { href: string };
  };
}

interface StoragesCollection {
  _type: string;
  total: number;
  count: number;
  pageSize: number;
  offset: number;
  _embedded?: {
    elements?: OpenProjectApiStorage[];
  };
}

export interface OpenProjectApiProjectStorage {
  id: number;
  projectFolderMode?: string;
  _links: {
    project: { href: string };
    storage: { href: string };
    projectFolder?: { href: string };
  };
}

export interface OpenProjectApiFileLink {
  id: number;
  originData?: {
    name?: string;
  };
  _links: {
    self: {
      href: string;
      title?: string;
    };
  };
}

interface ProjectStoragesCollection {
  _type: string;
  total: number;
  count: number;
  pageSize: number;
  offset: number;
  _embedded?: {
    elements?: OpenProjectApiProjectStorage[];
  };
}

interface FileLinksCollection {
  _type: string;
  total: number;
  count: number;
  pageSize: number;
  offset: number;
  _embedded?: {
    elements?: OpenProjectApiFileLink[];
  };
}

export interface AdminCredentials {
  username: string;
  password: string;
}

const API_BASE_URL = `https://${testConfig.openproject.host}/api/v3`;

const DEFAULT_ADMIN_CREDENTIALS: AdminCredentials = {
  username: ADMIN_USER.username,
  password: ADMIN_USER.password,
};

function buildBasicAuthHeader({ username, password }: AdminCredentials): string {
  const encoded = Buffer.from(`${username}:${password}`).toString('base64');
  return `Basic ${encoded}`;
}

async function apiRequest<T>(
  endpoint: string,
  method: 'GET' | 'PATCH' | 'POST' | 'DELETE',
  credentials: AdminCredentials,
  body?: Record<string, unknown>
): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/hal+json',
    authorization: buildBasicAuthHeader(credentials),
  };

  let payload: string | undefined;
  if (body) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const response = await tlsFetch(`${API_BASE_URL}${endpoint}`, {
    method,
    headers,
    body: payload,
  });

  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      `OpenProject API request failed: ${method} ${endpoint} - ${response.status} ${response.statusText} - ${message}`
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

async function listUsers(credentials: AdminCredentials): Promise<OpenProjectApiUser[]> {
  const data = await apiRequest<UsersCollection>(
    '/users?offset=1&pageSize=200',
    'GET',
    credentials
  );
  return data._embedded?.elements ?? [];
}

function matchUser(user: OpenProjectApiUser, identifier: string): boolean {
  const normalized = identifier.toLowerCase();
  const login = user.login.toLowerCase();
  const email = user.email?.toLowerCase();
  if (login === normalized || email === normalized) {
    return true;
  }
  // SSO often stores login as email (brian@example.com) while Keycloak uses short username.
  const emailAlias = `${normalized}@example.com`;
  if (login === emailAlias || email === emailAlias) {
    return true;
  }
  const localPart = (email ?? login).split('@')[0];
  return localPart === normalized;
}

async function findUserByIdentifier(
  identifier: string,
  credentials: AdminCredentials
): Promise<OpenProjectApiUser | undefined> {
  const users = await listUsers(credentials);
  return users.find((user) => matchUser(user, identifier));
}

async function updateUserAdminStatus(
  userId: number,
  isAdmin: boolean,
  credentials: AdminCredentials
): Promise<void> {
  await apiRequest(
    `/users/${userId}`,
    'PATCH',
    credentials,
    { admin: isAdmin }
  );
}

export interface EnsureAdminResult {
  userId: number;
  updated: boolean;
}

interface OpenProjectApiRole {
  id: number;
  name: string;
}

interface RolesCollection {
  _embedded?: {
    elements?: OpenProjectApiRole[];
  };
}

interface OpenProjectApiMembership {
  id: number;
  _links: {
    project: { href: string };
    principal: { href: string };
    roles: Array<{ href: string; title?: string }>;
  };
}

interface MembershipsCollection {
  _embedded?: {
    elements?: OpenProjectApiMembership[];
  };
}

export interface EnsureProjectMemberResult {
  userId: number;
  projectId: number;
  created: boolean;
}

export async function findOpenProjectUser(
  identifier: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiUser | undefined> {
  return findUserByIdentifier(identifier, credentials);
}

export interface EnsureLocalUserResult {
  userId: number;
  created: boolean;
}

/**
 * Idempotently create a local (password-auth) OpenProject user via API v3.
 * If the user already exists, returns their id without changing password/fields.
 */
export async function ensureOpenProjectLocalUser(
  user: TestUser,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<EnsureLocalUserResult> {
  const existing = await findUserByIdentifier(user.username, credentials);
  if (existing) {
    logInfo('OpenProject user already exists: %s (id=%s)', user.username, existing.id);
    return { userId: existing.id, created: false };
  }

  const email = user.email ?? `${user.username}@example.com`;
  const created = await apiRequest<OpenProjectApiUser>(
    '/users',
    'POST',
    credentials,
    {
      login: user.username,
      email,
      firstName: user.firstName ?? user.username,
      lastName: user.lastName ?? 'User',
      password: user.password,
      status: 'active',
      language: 'en',
    }
  );

  logInfo('Created OpenProject user: %s (id=%s)', user.username, created.id);
  return { userId: created.id, created: true };
}

export async function ensureUserIsAdmin(
  identifier: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<EnsureAdminResult> {
  const user = await findUserByIdentifier(identifier, credentials);

  if (!user) {
    throw new Error(`OpenProject user '${identifier}' not found via API`);
  }

  if (!user.admin) {
    await updateUserAdminStatus(user.id, true, credentials);
    return { userId: user.id, updated: true };
  }

  return { userId: user.id, updated: false };
}

export async function setUserAdmin(
  userId: number,
  isAdmin: boolean,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<void> {
  await updateUserAdminStatus(userId, isAdmin, credentials);
}

export async function findOpenProjectRoleByName(
  roleName: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiRole | undefined> {
  const data = await apiRequest<RolesCollection>('/roles', 'GET', credentials);
  return data._embedded?.elements?.find(
    (role) => role.name.toLowerCase() === roleName.toLowerCase()
  );
}

async function findRoleByName(
  roleName: string,
  credentials: AdminCredentials
): Promise<OpenProjectApiRole | undefined> {
  return findOpenProjectRoleByName(roleName, credentials);
}

function getPrincipalIdFromHref(principalHref: string): number | undefined {
  const match = principalHref.match(/\/users\/(\d+)/);
  return match ? Number(match[1]) : undefined;
}

async function listProjectMemberships(
  projectId: number,
  credentials: AdminCredentials
): Promise<OpenProjectApiMembership[]> {
  const filters = encodeURIComponent(
    JSON.stringify([
      {
        project: {
          operator: '=',
          values: [String(projectId)],
        },
      },
    ])
  );

  const data = await apiRequest<MembershipsCollection>(
    `/memberships?filters=${filters}`,
    'GET',
    credentials
  );

  return data._embedded?.elements ?? [];
}

export async function ensureUserIsProjectMember(
  userIdentifier: string,
  projectIdentifier: string,
  roleName = 'Member',
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<EnsureProjectMemberResult> {
  const user = await findUserByIdentifier(userIdentifier, credentials);
  if (!user) {
    throw new Error(`OpenProject user '${userIdentifier}' not found via API`);
  }

  const project = await findProjectByIdentifierOrName(projectIdentifier, credentials);
  if (!project) {
    throw new Error(`OpenProject project '${projectIdentifier}' not found via API`);
  }

  const role = await findRoleByName(roleName, credentials);
  if (!role) {
    throw new Error(`OpenProject role '${roleName}' not found via API`);
  }

  const memberships = await listProjectMemberships(project.id, credentials);
  const existing = memberships.find(
    (membership) => getPrincipalIdFromHref(membership._links.principal.href) === user.id
  );

  if (existing) {
    const hasRole = existing._links.roles.some((r) => r.href === `/api/v3/roles/${role.id}`);
    if (!hasRole) {
      await apiRequest(`/memberships/${existing.id}`, 'PATCH', credentials, {
        _links: {
          roles: [{ href: `/api/v3/roles/${role.id}` }],
        },
      });
      logInfo(
        'Updated OpenProject membership role for %s on %s → %s',
        userIdentifier,
        projectIdentifier,
        roleName,
      );
    }
    return { userId: user.id, projectId: project.id, created: false };
  }

  await apiRequest(
    '/memberships',
    'POST',
    credentials,
    {
      _links: {
        project: { href: `/api/v3/projects/${project.id}` },
        principal: { href: `/api/v3/users/${user.id}` },
        roles: [{ href: `/api/v3/roles/${role.id}` }],
      },
      _meta: {
        sendNotification: false,
      },
    }
  );

  return { userId: user.id, projectId: project.id, created: true };
}

export interface EnsureNotProjectMemberResult {
  userId: number;
  projectId: number;
  removed: boolean;
}

/**
 * Idempotently remove a user from a project membership via API v3.
 */
export async function ensureUserIsNotProjectMember(
  userIdentifier: string,
  projectIdentifier: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<EnsureNotProjectMemberResult> {
  const user = await findUserByIdentifier(userIdentifier, credentials);
  if (!user) {
    throw new Error(`OpenProject user '${userIdentifier}' not found via API`);
  }

  const project = await findProjectByIdentifierOrName(projectIdentifier, credentials);
  if (!project) {
    throw new Error(`OpenProject project '${projectIdentifier}' not found via API`);
  }

  const memberships = await listProjectMemberships(project.id, credentials);
  const membership = memberships.find(
    (m) => getPrincipalIdFromHref(m._links.principal.href) === user.id
  );

  if (!membership) {
    return { userId: user.id, projectId: project.id, removed: false };
  }

  await apiRequest(`/memberships/${membership.id}`, 'DELETE', credentials);
  logInfo(
    'Removed OpenProject user %s from project %s (membership %s)',
    userIdentifier,
    projectIdentifier,
    membership.id
  );
  return { userId: user.id, projectId: project.id, removed: true };
}

export async function listProjects(
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiProject[]> {
  const data = await apiRequest<ProjectsCollection>(
    '/projects?offset=1&pageSize=200',
    'GET',
    credentials
  );
  return data._embedded?.elements ?? [];
}

export async function findProjectByIdentifierOrName(
  identifierOrName: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiProject | undefined> {
  const projects = await listProjects(credentials);
  const normalized = identifierOrName.toLowerCase();

  return projects.find((project) => {
    return (
      project.identifier.toLowerCase() === normalized ||
      project.name.toLowerCase() === normalized
    );
  });
}

export async function waitForProjectCreated(
  identifierOrName: string,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const project = await findProjectByIdentifierOrName(identifierOrName, credentials);
    if (project) return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Timed out waiting for project "${identifierOrName}" to be created`);
}

export async function listStorages(
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiStorage[]> {
  const data = await apiRequest<StoragesCollection>(
    '/storages?offset=1&pageSize=200',
    'GET',
    credentials
  );
  return data._embedded?.elements ?? [];
}

function getStorageIdFromHref(storageHref: string): number | undefined {
  const match = storageHref.match(/\/storages\/(\d+)/);
  return match ? Number(match[1]) : undefined;
}

async function findNextcloudStorage(
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiStorage | undefined> {
  const storages = await listStorages(credentials);
  return storages.find((storage) => storage.name.toLowerCase().includes('nextcloud'));
}

/** Replace OP storage OAuth client credentials (NC app client id/secret). */
export async function replaceNextcloudStorageOauthClientCredentials(
  clientId: string,
  clientSecret: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS,
): Promise<void> {
  const storage = await findNextcloudStorage(credentials);
  if (!storage) {
    throw new Error('No Nextcloud file storage found to update OAuth credentials');
  }
  await apiRequest(`/storages/${storage.id}/oauth_client_credentials`, 'POST', credentials, {
    clientId,
    clientSecret,
  });
  logInfo(
    'Replaced Nextcloud storage OAuth client credentials via API (%s…)',
    clientId.slice(0, 8),
  );
}

async function isNextcloudProjectStorageHealthy(
  projectId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<boolean> {
  const nextcloudStorage = await findNextcloudStorage(credentials);
  if (!nextcloudStorage) {
    return false;
  }

  const projectStorages = await listProjectStorages(projectId, credentials);
  const linkedStorage = projectStorages.find((projectStorage) => {
    const storageId = getStorageIdFromHref(projectStorage._links.storage.href);
    return storageId === nextcloudStorage.id;
  });

  if (!linkedStorage) {
    return false;
  }

  const projectFolderHref = linkedStorage._links.projectFolder?.href;
  if (projectFolderHref) {
    return true;
  }

  // oauth2 AMPF often leaves projectFolder unset until a later sync; linked storage
  // is enough for Files-tab flows (WebDAV seeds MKCOL the project path themselves).
  return testConfig.setupMethod === 'oauth2';
}

export async function waitForNextcloudStorageHealthy(
  projectIdentifier: string,
  options: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    credentials?: AdminCredentials;
  } = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const credentials = options.credentials ?? DEFAULT_ADMIN_CREDENTIALS;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const project = await findProjectByIdentifierOrName(projectIdentifier, credentials);
    if (!project) {
      throw new Error(
        `OpenProject project '${projectIdentifier}' not found while waiting for Nextcloud storage health.`
      );
    }

    if (await isNextcloudProjectStorageHealthy(project.id, credentials)) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(
    `Timed out waiting for Nextcloud storage to become healthy for project '${projectIdentifier}'.`
  );
}

export async function listProjectStorages(
  projectId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiProjectStorage[]> {
  const filters = encodeURIComponent(
    JSON.stringify([
      {
        project_id: {
          operator: '=',
          values: [String(projectId)],
        },
      },
    ])
  );

  const data = await apiRequest<ProjectStoragesCollection>(
    `/project_storages?filters=${filters}`,
    'GET',
    credentials
  );

  return data._embedded?.elements ?? [];
}

/**
 * Remove the instance Nextcloud storage link from a project (no-op if absent).
 * Used to restore multi-project enable tests that temporarily link seeded projects.
 */
export async function deleteNextcloudProjectStorage(
  projectIdentifier: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS,
): Promise<boolean> {
  const project = await findProjectByIdentifierOrName(projectIdentifier, credentials);
  if (!project) {
    return false;
  }

  const nextcloudStorage = await findNextcloudStorage(credentials);
  if (!nextcloudStorage) {
    return false;
  }

  const projectStorages = await listProjectStorages(project.id, credentials);
  const linked = projectStorages.find(
    (projectStorage) =>
      getStorageIdFromHref(projectStorage._links.storage.href) === nextcloudStorage.id,
  );
  if (!linked) {
    return false;
  }

  await apiRequest(`/project_storages/${linked.id}`, 'DELETE', credentials);
  logInfo(
    'Deleted Nextcloud project storage #%s from %s',
    linked.id,
    projectIdentifier,
  );
  return true;
}

export async function listWorkPackageFileLinks(
  workPackageId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<OpenProjectApiFileLink[]> {
  const data = await apiRequest<FileLinksCollection>(
    `/work_packages/${workPackageId}/file_links`,
    'GET',
    credentials
  );
  return data._embedded?.elements ?? [];
}

export async function deleteFileLink(
  fileLinkId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<void> {
  await apiRequest<void>(
    `/file_links/${fileLinkId}`,
    'DELETE',
    credentials
  );
}

export async function deleteWorkPackageFileLinksByName(
  workPackageId: number,
  fileName: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<number> {
  const fileLinks = await listWorkPackageFileLinks(workPackageId, credentials);
  const matchingLinks = fileLinks.filter((fileLink) => {
    return fileLink.originData?.name === fileName || fileLink._links.self.title === fileName;
  });

  for (const fileLink of matchingLinks) {
    await deleteFileLink(fileLink.id, credentials);
  }

  return matchingLinks.length;
}

/**
 * Delete an OpenProject project by identifier or name.
 * Returns true if the project was deleted, false if it didn't exist.
 */
export async function deleteProject(
  identifierOrName: string,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS
): Promise<boolean> {
  const project = await findProjectByIdentifierOrName(identifierOrName, credentials);
  
  if (!project) {
    return false;
  }

  await apiRequest(
    `/projects/${project.id}`,
    'DELETE',
    credentials
  );

  return true;
}

export async function deleteWorkPackage(
  workPackageId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS,
): Promise<void> {
  await apiRequest<void>(
    `/work_packages/${workPackageId}`,
    'DELETE',
    credentials,
  );
}

interface TypesCollection {
  _embedded?: {
    elements?: Array<{ id: number; name: string }>;
  };
}

export interface CreateWorkPackageOptions {
  projectIdentifier: string;
  subject: string;
  /** Defaults to Task. */
  typeName?: string;
}

/** Create a work package via API; returns the new id. */
export async function createWorkPackage(
  options: CreateWorkPackageOptions,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS,
): Promise<{ id: number }> {
  const project = await findProjectByIdentifierOrName(options.projectIdentifier, credentials);
  if (!project) {
    throw new Error(`Project not found: ${options.projectIdentifier}`);
  }

  const typeName = options.typeName ?? 'Task';
  const types = await apiRequest<TypesCollection>('/types', 'GET', credentials);
  const type = types._embedded?.elements?.find((t) => t.name === typeName);
  if (!type) {
    throw new Error(`Work package type not found: ${typeName}`);
  }

  const created = await apiRequest<{ id: number }>(
    '/work_packages',
    'POST',
    credentials,
    {
      subject: options.subject,
      _links: {
        project: { href: `/api/v3/projects/${project.id}` },
        type: { href: `/api/v3/types/${type.id}` },
      },
    },
  );
  logInfo('Created work package #%s (%s) in %s', created.id, options.subject, options.projectIdentifier);
  return { id: created.id };
}

/** True when GET /file_links/:id returns 200 (false on 404). */
export async function fileLinkExists(
  fileLinkId: number,
  credentials: AdminCredentials = DEFAULT_ADMIN_CREDENTIALS,
): Promise<boolean> {
  const response = await tlsFetch(`${API_BASE_URL}/file_links/${fileLinkId}`, {
    method: 'GET',
    headers: {
      accept: 'application/hal+json',
      authorization: buildBasicAuthHeader(credentials),
    },
  });
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    const message = await response.text();
    throw new Error(
      `OpenProject API request failed: GET /file_links/${fileLinkId} - ${response.status} ${response.statusText} - ${message}`,
    );
  }
  return true;
}


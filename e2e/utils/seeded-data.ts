import * as fs from 'fs';
import * as path from 'path';
import {
  findFirstWorkPackageIdInProject,
  findProjectByIdentifierOrName,
  getStorageFileByHref,
  listProjectStorages,
  listStorages,
  type OpenProjectApiProject,
} from './openproject-api';
import { listNextcloudChildFolderNames } from './nextcloud-api';
import { ALICE_USER, OLIVER_OAUTH_USER, type TestUser } from './test-users';
import { testConfig } from './config';
import { getErrorMessage } from './error-utils';
import { logInfo, logWarn } from './logger';

function seedBrowserUser(): TestUser {
  return testConfig.setupMethod === 'oauth2' ? OLIVER_OAUTH_USER : ALICE_USER;
}

/** Classic seed keys; live identifier/name come from the OP API. */
const DEMO_SEED_KEY = 'demo-project';
const SCRUM_SEED_KEY = 'your-scrum-project';

export interface SeedSnapshot {
  demo: OpenProjectApiProject;
  scrum: OpenProjectApiProject;
  demoProbeWorkPackageId: number;
}

const SEED_FILE = path.resolve(path.dirname(__dirname), 'test-results', 'e2e-seed.json');

let cachedSnapshot: SeedSnapshot | undefined;
let cachedAmpfFolder: string | undefined;

async function requireProject(seedKey: string): Promise<OpenProjectApiProject> {
  const project = await findProjectByIdentifierOrName(seedKey);
  if (!project) {
    throw new Error(`Seeded OpenProject project not found for '${seedKey}'`);
  }
  return project;
}

async function resolveSnapshot(): Promise<SeedSnapshot> {
  if (cachedSnapshot) return cachedSnapshot;

  if (fs.existsSync(SEED_FILE)) {
    try {
      cachedSnapshot = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')) as SeedSnapshot;
      return cachedSnapshot;
    } catch (error: unknown) {
      logWarn('Failed to read %s: %s', SEED_FILE, getErrorMessage(error));
    }
  }

  const demo = await requireProject(DEMO_SEED_KEY);
  const scrum = await requireProject(SCRUM_SEED_KEY);
  const demoProbeWorkPackageId = await findFirstWorkPackageIdInProject(demo.identifier);
  if (!demoProbeWorkPackageId) {
    throw new Error(`No work packages in seeded Demo project (${demo.identifier})`);
  }

  cachedSnapshot = { demo, scrum, demoProbeWorkPackageId };
  return cachedSnapshot;
}

/** Fetch seed projects + first Demo WP and persist for workers. */
export async function writeSeedSnapshot(): Promise<SeedSnapshot> {
  cachedSnapshot = undefined;
  cachedAmpfFolder = undefined;
  if (fs.existsSync(SEED_FILE)) fs.unlinkSync(SEED_FILE);
  const snapshot = await resolveSnapshot();
  fs.mkdirSync(path.dirname(SEED_FILE), { recursive: true });
  fs.writeFileSync(SEED_FILE, JSON.stringify(snapshot));
  logInfo(
    'Seed snapshot: Demo %s (%s) probe WP #%s; Scrum %s (%s)',
    snapshot.demo.name,
    snapshot.demo.identifier,
    snapshot.demoProbeWorkPackageId,
    snapshot.scrum.name,
    snapshot.scrum.identifier,
  );
  return snapshot;
}

export async function demoProject(): Promise<OpenProjectApiProject> {
  return (await resolveSnapshot()).demo;
}

export async function scrumProject(): Promise<OpenProjectApiProject> {
  return (await resolveSnapshot()).scrum;
}

export async function demoProbeWorkPackageId(): Promise<number> {
  return (await resolveSnapshot()).demoProbeWorkPackageId;
}

async function ampfFolderFromStorageApi(demo: OpenProjectApiProject): Promise<string | undefined> {
  const storages = await listStorages();
  const nextcloud = storages.find((storage) => storage.name.toLowerCase().includes('nextcloud'));
  if (!nextcloud) return undefined;

  const projectStorages = await listProjectStorages(demo.id);
  const linked = projectStorages.find((projectStorage) =>
    projectStorage._links.storage.href.includes(`/storages/${nextcloud.id}`),
  );
  const href = linked?._links.projectFolder?.href;
  if (!href) return undefined;

  try {
    const file = await getStorageFileByHref(href);
    return file.name || undefined;
  } catch (error: unknown) {
    logWarn('AMPF storage file lookup failed: %s', getErrorMessage(error));
    return undefined;
  }
}

async function ampfFolderFromWebDav(demo: OpenProjectApiProject): Promise<string | undefined> {
  try {
    const names = await listNextcloudChildFolderNames('OpenProject', seedBrowserUser());
    return names.find((name) => name === demo.name || name.startsWith(`${demo.name} (`));
  } catch (error: unknown) {
    logWarn('AMPF WebDAV folder listing failed: %s', getErrorMessage(error));
    return undefined;
  }
}

/** Live AMPF folder name under Nextcloud `OpenProject/`. Resolved lazily after storage link. */
export async function ampfProjectFolder(): Promise<string> {
  if (cachedAmpfFolder) return cachedAmpfFolder;

  const demo = await demoProject();
  const fromApi = await ampfFolderFromStorageApi(demo);
  const folder = fromApi ?? (await ampfFolderFromWebDav(demo));
  if (folder) {
    cachedAmpfFolder = folder;
    logInfo('AMPF project folder: %s', folder);
    return folder;
  }

  // Seed user may not have connected yet. OP names the folder "<project name> (<project id>)".
  // Do not cache: a later lookup can still resolve the live name. A missing folder still fails visibility.
  const fallback = `${demo.name} (${demo.id})`;
  logWarn(
    'AMPF folder for Demo project %s not listed yet; using %s',
    demo.name,
    fallback,
  );
  return fallback;
}

import * as fs from 'fs';
import * as path from 'path';
import { getErrorMessage } from '../utils/error-utils';
import { logDebug, logError, logInfo, logWarn } from '../utils/logger';
import {
  SQUASH_AUTOMATED_REFERENCE_ANNOTATION,
  SQUASH_DATASET_NAME_ANNOTATION,
  SQUASH_STEP_COUNT_ANNOTATION,
  SQUASH_TEST_CASE_ID_ANNOTATION,
  isMockSquashTestCaseId,
  squashAutomatedReference,
} from '../utils/squash-metadata';

type SquashStatus =
  | 'BLOCKED'
  | 'CANCELLED'
  | 'SUCCESS'
  | 'RUNNING'
  | 'SKIPPED'
  | 'FAILURE'
  | 'READY';

interface SquashAttachment {
  name: string;
  content: string;
}

interface SquashStepResult {
  status: SquashStatus;
  attachments?: SquashAttachment[];
}

interface SquashTestResult {
  reference: string;
  dataset_name?: string;
  status: SquashStatus;
  duration?: number;
  failure_details?: string[];
  attachments?: SquashAttachment[];
  test_steps?: SquashStepResult[];
}

interface SquashPayload {
  automated_test_suite?: {
    attachments?: SquashAttachment[];
  };
  tests: SquashTestResult[];
}

interface Annotation {
  type: string;
  description?: string;
}

interface CollectedTest {
  reference: string;
  testCaseId?: number;
  datasetName?: string;
  title: string;
  file?: string;
  status: SquashStatus;
  duration: number;
  failureDetails: string[];
  attachments: SquashAttachment[];
  testSteps: SquashStepResult[];
  expectedStepCount?: number;
}

interface AttachmentPolicy {
  suiteExtensions: Set<string>;
  testExtensions: Set<string>;
  maxBytes: number;
}

interface PublisherConfig {
  baseUrl: string;
  apiToken: string;
  iterationId: string;
}

const defaultSquashTmUrl = 'https://squashtm.openproject.org/squash';
const defaultAttachmentMaxBytes = 5 * 1024 * 1024;
/** Never upload Playwright media/traces to Squash (HTML report keeps them locally). */
const squashBlockedAttachmentExtensions = new Set(['webm', 'mp4', 'zip']);
/**
 * Per-test file attachments default off (empty): base64 media caused HTTP 413 and the
 * execution paperclip stayed empty when import failed. HTML report stays on GitHub Artifacts.
 * Opt in with SQUASH_TM_TEST_ATTACHMENT_EXTENSIONS=txt,html,xml,doc,png,...
 */
const defaultTestAttachmentExtensions = '';

/** Soft ceiling for POST /import/results body; oversized payloads historically caused HTTP 413. */
const defaultPayloadWarnBytes = 1 * 1024 * 1024;
const maxFailureScreenshots = 1;

const fetchMaxAttempts = 3;
const fetchTimeoutMs = 30_000;
const e2eRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(e2eRoot, '..');

class MissingPlaywrightReportError extends Error {}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  if (args.has('--help')) {
    logInfo([
      'Usage: npm run squash:publish -- [--dry-run] [--skip-missing-auth]',
      '',
      'Environment:',
      '  SQUASH_TM_URL              Squash base URL, e.g. https://squashtm.openproject.org/squash',
      '  SQUASH_TM_API_TOKEN        Bearer token with permission to import results',
      '  SQUASH_TM_ITERATION_ID     Target iteration ID',
      '  SQUASH_TM_SYNC_TEST_PLAN   When true, add mapped test case IDs to the iteration before import',
      '  SQUASH_TM_IMPORT_STEPS     When true, import Playwright test.step() results as Squash test_steps',
      '  SQUASH_TM_VALIDATE_STEP_COUNT  When true with IMPORT_STEPS, compare counts to Squash TM test case',
      '  SQUASH_TM_STRICT_STEP_COUNT    When true, abort if step counts mismatch instead of skipping steps',
      '  SQUASH_TM_DRY_RUN          When true, write payload without publishing',
      '  SQUASH_TM_TEST_ATTACHMENT_EXTENSIONS  Allowed per-test attachment extensions',
      '                                      (default: empty — no files; use GitHub run',
      '                                      link in failure_details + suite github-run.txt;',
      '                                      webm/mp4/zip always blocked from Squash)',
      '  SQUASH_TM_MAX_FAILURE_SCREENSHOTS    Cap FAILURE screenshots when images allowed',
    ].join('\n'));
    return;
  }

  const dryRun = args.has('--dry-run') || envFlag('SQUASH_TM_DRY_RUN');
  const skipMissingAuth =
    args.has('--skip-missing-auth') || envFlag('SQUASH_TM_SKIP_MISSING_AUTH');
  let reportJsonPath: string;
  try {
    reportJsonPath = findPlaywrightJsonReport();
  } catch (error: unknown) {
    if (skipMissingAuth && error instanceof MissingPlaywrightReportError) {
      logWarn(`[Squash TM] ${error.message} Skipping publish.`);
      return;
    }
    throw error;
  }
  const reportRunDir = path.dirname(reportJsonPath);
  logInfo(`[Squash TM] Using Playwright report: ${reportJsonPath}`);
  const report = readJsonFile(reportJsonPath);
  const attachmentPolicy = getAttachmentPolicy();
  const collectedTests = mergeCollectedTests(
    collectMappedTests(report, reportRunDir, attachmentPolicy),
  ).filter((test) => {
    if (!isMockSquashTestCaseId(test.testCaseId)) return true;
    logWarn(`[Squash TM] Skipping mock test case id ${test.testCaseId} (${test.title}).`);
    return false;
  });

  if (collectedTests.length === 0) {
    const message = 'No Squash-mapped Playwright tests were present in this report.';
    if (envFlag('SQUASH_TM_REQUIRE_MAPPED_TESTS')) {
      throw new Error(message);
    }
    logWarn(`${message} Skipping Squash TM publishing.`);
    return;
  }

  const configForValidation = dryRun
    ? undefined
    : getPublisherConfig(skipMissingAuth);
  const testsForPayload = await prepareTestsForImport(
    collectedTests,
    configForValidation,
  );

  const payload = buildSquashPayload(testsForPayload, reportRunDir, attachmentPolicy);
  const outputPath = path.join(reportRunDir, 'squash-results.json');
  // Pretty artifact for humans; POST uses compact JSON below.
  fs.writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const compactBody = JSON.stringify(payload);
  const payloadBytes = Buffer.byteLength(compactBody, 'utf8');
  const warnBytes =
    parsePositiveInteger(process.env.SQUASH_TM_PAYLOAD_WARN_BYTES) ?? defaultPayloadWarnBytes;
  logInfo(`[Squash TM] Wrote payload: ${outputPath}`);
  logInfo(`[Squash TM] Compact payload size: ${payloadBytes} bytes`);
  if (payloadBytes > warnBytes) {
    logWarn(
      `[Squash TM] Compact payload (${payloadBytes} bytes) exceeds warn threshold ` +
        `(${warnBytes} bytes); Squash/proxy may return HTTP 413.`,
    );
  }
  logInfo(`[Squash TM] Mapped test results: ${summarizeStatuses(payload.tests)}`);

  if (dryRun) {
    logInfo('[Squash TM] Dry run enabled; not publishing results.');
    return;
  }

  const config = configForValidation ?? getPublisherConfig(skipMissingAuth);
  if (!config) return;

  if (envFlag('SQUASH_TM_SYNC_TEST_PLAN')) {
    await syncIterationTestPlan(config, collectedTests);
  }

  await publishResults(config, payload, compactBody);
}

function findPlaywrightJsonReport(): string {
  const configuredJson = process.env.SQUASH_TM_PLAYWRIGHT_JSON;
  if (configuredJson) {
    const fullPath = path.resolve(process.cwd(), configuredJson);
    assertFileExists(fullPath);
    return fullPath;
  }

  const reportRoot = path.resolve(
    e2eRoot,
    process.env.SQUASH_TM_PLAYWRIGHT_REPORT_DIR || 'playwright-report',
  );

  if (!fs.existsSync(reportRoot)) {
    throw new MissingPlaywrightReportError(`Playwright report directory not found: ${reportRoot}`);
  }

  const runDirs = fs.readdirSync(reportRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('run-'))
    .map((entry) => path.join(reportRoot, entry.name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

  for (const runDir of runDirs) {
    const candidate = path.join(runDir, 'results.json');
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new MissingPlaywrightReportError(`No Playwright results.json found under ${reportRoot}`);
}

function readJsonFile(filePath: string): unknown {
  assertFileExists(filePath);
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

function assertFileExists(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
}

function collectMappedTests(
  report: unknown,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): CollectedTest[] {
  const reportObject = asObject(report);
  if (!reportObject) return [];

  const collected: CollectedTest[] = [];
  for (const suite of asArray(reportObject.suites)) {
    collectFromSuite(suite, reportRunDir, attachmentPolicy, collected);
  }
  return collected;
}

function collectFromSuite(
  suite: unknown,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
  collected: CollectedTest[],
): void {
  const suiteObject = asObject(suite);
  if (!suiteObject) return;

  for (const spec of asArray(suiteObject.specs)) {
    collectFromSpec(spec, reportRunDir, attachmentPolicy, collected);
  }

  for (const childSuite of asArray(suiteObject.suites)) {
    collectFromSuite(childSuite, reportRunDir, attachmentPolicy, collected);
  }
}

function collectFromSpec(
  spec: unknown,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
  collected: CollectedTest[],
): void {
  const specObject = asObject(spec);
  if (!specObject) return;

  const specTitle = getString(specObject.title) || '(untitled Playwright test)';
  const specFile = getString(specObject.file);
  const specAnnotations = getAnnotations(specObject.annotations);

  for (const test of asArray(specObject.tests)) {
    const testObject = asObject(test);
    if (!testObject) continue;

    const annotations = [
      ...specAnnotations,
      ...getAnnotations(testObject.annotations),
    ];
    const testCaseId = parsePositiveInteger(
      getAnnotationDescription(annotations, SQUASH_TEST_CASE_ID_ANNOTATION),
    );
    const explicitReference = getAnnotationDescription(
      annotations,
      SQUASH_AUTOMATED_REFERENCE_ANNOTATION,
    );
    const reference = explicitReference || (
      testCaseId ? buildAutomatedReferenceFromReport(specFile, specTitle) : undefined
    );
    if (!reference) continue;

    const datasetName = getAnnotationDescription(annotations, SQUASH_DATASET_NAME_ANNOTATION);
    const expectedStepCount = parsePositiveInteger(
      getAnnotationDescription(annotations, SQUASH_STEP_COUNT_ANNOTATION),
    );
    const summary = summarizePlaywrightTest(testObject, reportRunDir, attachmentPolicy);
    // Auth-mode gated skips (skipUnlessSetupMethod) are not this stack's suite —
    // omit them so Squash does not record SKIPPED for the wrong setup method.
    if (
      summary.status === 'SKIPPED' &&
      isSetupMethodGatedSkip(annotations, summary.failureDetails)
    ) {
      logInfo(
        `[Squash TM] Omitting SETUP_METHOD-gated skip (not in this run's auth suite): ${reference}`,
      );
      continue;
    }

    const importSteps = envFlag('SQUASH_TM_IMPORT_STEPS');
    const testSteps = importSteps
      ? collectTopLevelPlaywrightSteps(testObject, reportRunDir, attachmentPolicy)
      : [];

    collected.push({
      reference,
      testCaseId,
      datasetName,
      title: specTitle,
      file: specFile,
      status: summary.status,
      duration: summary.duration,
      failureDetails: summary.failureDetails,
      attachments: summary.attachments,
      testSteps,
      expectedStepCount,
    });
  }
}

/** True when Playwright skipped because SETUP_METHOD did not match the suite gate. */
function isSetupMethodGatedSkip(
  annotations: Annotation[],
  failureDetails: string[],
): boolean {
  const setupMethodSkip = /Requires SETUP_METHOD/i;
  for (const annotation of annotations) {
    if (
      (annotation.type === 'skip' || annotation.type === 'fix') &&
      annotation.description &&
      setupMethodSkip.test(annotation.description)
    ) {
      return true;
    }
  }
  return failureDetails.some((detail) => setupMethodSkip.test(detail));
}

function buildAutomatedReferenceFromReport(
  specFile: string | undefined,
  testTitle: string,
): string | undefined {
  if (!specFile) return undefined;

  let specPathFromRepoRoot = specFile.replace(/\\/g, '/');
  if (path.isAbsolute(specPathFromRepoRoot)) {
    specPathFromRepoRoot = path
      .relative(repoRoot, specPathFromRepoRoot)
      .replace(/\\/g, '/');
  } else if (specPathFromRepoRoot.startsWith('tests/')) {
    specPathFromRepoRoot = `e2e/${specPathFromRepoRoot}`;
  } else if (specPathFromRepoRoot.startsWith('e2e/tests/')) {
    return squashAutomatedReference(specPathFromRepoRoot, testTitle);
  } else {
    specPathFromRepoRoot = `e2e/tests/${specPathFromRepoRoot}`;
  }

  return squashAutomatedReference(specPathFromRepoRoot, testTitle);
}

function summarizePlaywrightTest(
  testObject: Record<string, unknown>,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): Pick<CollectedTest, 'status' | 'duration' | 'failureDetails' | 'attachments'> {
  const results = asArray(testObject.results)
    .map((result) => asObject(result))
    .filter((result): result is Record<string, unknown> => Boolean(result));

  if (results.length === 0 || getString(testObject.status) === 'skipped') {
    return {
      status: 'SKIPPED',
      duration: 0,
      failureDetails: [],
      attachments: [],
    };
  }

  const lastResult = results[results.length - 1];
  const status = mapPlaywrightStatus(getString(lastResult.status), getString(testObject.status));
  const duration = results.reduce((sum, result) => sum + getNonNegativeNumber(result.duration), 0);
  let failureDetails = results.flatMap((result) => getFailureDetails(result));
  // Import API has no Comments field — put the report link where Squash already shows text.
  const reportLink = getGithubRunReportHint();
  if (status === 'FAILURE' && reportLink) {
    failureDetails = [reportLink, ...failureDetails];
  }

  let attachments: SquashAttachment[] = [];
  if (attachmentPolicy.testExtensions.size > 0) {
    attachments = results.flatMap((result) =>
      getResultAttachments(result, reportRunDir, attachmentPolicy),
    );
    if (status === 'FAILURE') {
      const screenshotCap =
        parseNonNegativeInteger(process.env.SQUASH_TM_MAX_FAILURE_SCREENSHOTS) ??
        maxFailureScreenshots;
      attachments = capFailureScreenshots(attachments, screenshotCap);
    }
  }

  return {
    status,
    duration,
    failureDetails,
    attachments,
  };
}

function capFailureScreenshots(
  attachments: SquashAttachment[],
  maxScreenshots: number,
): SquashAttachment[] {
  let keptScreenshots = 0;
  const capped: SquashAttachment[] = [];

  for (const attachment of attachments) {
    const extension = path.extname(attachment.name).replace('.', '').toLowerCase();
    const isScreenshot = extension === 'png' || extension === 'jpg' || extension === 'jpeg';
    if (isScreenshot) {
      if (keptScreenshots >= maxScreenshots) {
        logWarn(
          `[Squash TM] Dropping extra FAILURE screenshot to limit payload size: ${attachment.name}`,
        );
        continue;
      }
      keptScreenshots += 1;
    }
    capped.push(attachment);
  }

  return capped;
}

function mapPlaywrightStatus(
  resultStatus: string | undefined,
  testStatus: string | undefined,
): SquashStatus {
  switch (resultStatus) {
    case 'passed':
      return 'SUCCESS';
    case 'failed':
    case 'timedOut':
      return 'FAILURE';
    case 'skipped':
      return 'SKIPPED';
    case 'interrupted':
      return 'CANCELLED';
    default:
      break;
  }

  switch (testStatus) {
    case 'expected':
    case 'flaky':
      return 'SUCCESS';
    case 'unexpected':
      return 'FAILURE';
    case 'skipped':
      return 'SKIPPED';
    default:
      return 'BLOCKED';
  }
}

function getFailureDetails(result: Record<string, unknown>): string[] {
  const failures: string[] = [];
  for (const error of asArray(result.errors)) {
    const message = describeError(error);
    if (message) failures.push(limitText(message, 4000));
  }

  const singleError = describeError(result.error);
  if (singleError) failures.push(limitText(singleError, 4000));

  return [...new Set(failures)];
}

function describeError(error: unknown): string | undefined {
  const errorObject = asObject(error);
  if (errorObject) {
    const json = safeJson(errorObject);
    return (
      getString(errorObject.message) ||
      getString(errorObject.stack) ||
      getString(errorObject.value) ||
      (json ? limitText(json, 4000) : undefined)
    );
  }

  return typeof error === 'string' ? error : undefined;
}

function getResultAttachments(
  result: Record<string, unknown>,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): SquashAttachment[] {
  return asArray(result.attachments).flatMap((attachment) => {
    const attachmentObject = asObject(attachment);
    if (!attachmentObject) return [];

    const attachmentPath = getString(attachmentObject.path);
    if (!attachmentPath) return [];

    const rawAttachmentName =
      getString(attachmentObject.name) || path.basename(attachmentPath);
    const attachmentName = path.extname(rawAttachmentName)
      ? rawAttachmentName
      : `${rawAttachmentName}${path.extname(attachmentPath)}`;
    const resolvedPath = resolveAttachmentPath(attachmentPath, reportRunDir);

    const squashAttachment = createFileAttachment(
      resolvedPath,
      attachmentName,
      attachmentPolicy.testExtensions,
      attachmentPolicy.maxBytes,
    );
    return squashAttachment ? [squashAttachment] : [];
  });
}

function resolveAttachmentPath(attachmentPath: string, reportRunDir: string): string {
  if (path.isAbsolute(attachmentPath)) return attachmentPath;

  const reportRelativePath = path.resolve(reportRunDir, attachmentPath);
  if (fs.existsSync(reportRelativePath)) return reportRelativePath;

  return path.resolve(e2eRoot, attachmentPath);
}

function collectTopLevelPlaywrightSteps(
  testObject: Record<string, unknown>,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): SquashStepResult[] {
  const results = asArray(testObject.results)
    .map((result) => asObject(result))
    .filter((result): result is Record<string, unknown> => Boolean(result));

  if (results.length === 0) return [];

  const lastResult = results[results.length - 1];
  return asArray(lastResult.steps).flatMap((step) => {
    const stepObject = asObject(step);
    if (!stepObject) return [];
    return [summarizePlaywrightStep(stepObject, reportRunDir, attachmentPolicy)];
  });
}

function summarizePlaywrightStep(
  stepObject: Record<string, unknown>,
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): SquashStepResult {
  const failureDetails = getFailureDetails(stepObject);
  const nestedSteps = asArray(stepObject.steps)
    .map((nested) => asObject(nested))
    .filter((nested): nested is Record<string, unknown> => Boolean(nested));

  let status: SquashStatus = failureDetails.length > 0 ? 'FAILURE' : 'SUCCESS';
  for (const nested of nestedSteps) {
    if (getFailureDetails(nested).length > 0) {
      status = 'FAILURE';
      break;
    }
  }

  // No step file attachments by default (same 413 / empty-paperclip problem as tests).
  const attachments: SquashAttachment[] = [];
  if (attachmentPolicy.testExtensions.size > 0) {
    if (status === 'FAILURE') {
      const stepTitle = getString(stepObject.title) || 'step';
      const summary = failureDetails.join('\n\n') || 'Step failed';
      const textAttachment = createTextAttachment(
        `${sanitizeAttachmentBaseName(stepTitle)}-failure.txt`,
        `${stepTitle}\n\n${summary}\n`,
        attachmentPolicy.testExtensions,
        attachmentPolicy.maxBytes,
      );
      if (textAttachment) attachments.push(textAttachment);
    }
    const stepAttachments = getResultAttachments(
      stepObject,
      reportRunDir,
      attachmentPolicy,
    ).filter((attachment) => {
      const extension = path.extname(attachment.name).replace('.', '').toLowerCase();
      return extension !== 'png' && extension !== 'jpg' && extension !== 'jpeg';
    });
    attachments.push(...stepAttachments);
  }

  return {
    status,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

function sanitizeAttachmentBaseName(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized.slice(0, 48) || 'step';
}

async function prepareTestsForImport(
  tests: CollectedTest[],
  config: PublisherConfig | undefined,
): Promise<CollectedTest[]> {
  if (!envFlag('SQUASH_TM_IMPORT_STEPS')) {
    return tests.map((test) => ({ ...test, testSteps: [] }));
  }

  const strict = envFlag('SQUASH_TM_STRICT_STEP_COUNT');
  const validateAgainstSquash = envFlag('SQUASH_TM_VALIDATE_STEP_COUNT') && Boolean(config);
  const prepared: CollectedTest[] = [];

  for (const test of tests) {
    let testSteps = [...test.testSteps];
    let playwrightStepCount = testSteps.length;

    logDebug(
      `[Squash TM] ${test.reference}: playwrightStepCount=${playwrightStepCount}, ` +
        `expectedStepCount=${test.expectedStepCount}`,
    );

    if (playwrightStepCount === 0 && !test.expectedStepCount) {
      prepared.push(test);
      continue;
    }

    // Squash requires test_steps.length === manual step count. On early FAIL/SKIP,
    // Playwright only records steps that started — pad the rest as SKIPPED.
    if (
      test.expectedStepCount !== undefined &&
      playwrightStepCount < test.expectedStepCount
    ) {
      const padCount = test.expectedStepCount - playwrightStepCount;
      logWarn(
        `[Squash TM] ${test.reference}: padding ${padCount} unfinished step(s) as SKIPPED ` +
          `to match squash_step_count annotation (${test.expectedStepCount}).`,
      );
      for (let i = 0; i < padCount; i++) {
        testSteps.push({ status: 'SKIPPED' });
      }
      playwrightStepCount = testSteps.length;
    }

    if (test.expectedStepCount !== undefined && playwrightStepCount !== test.expectedStepCount) {
      const message =
        `[Squash TM] ${test.reference}: Playwright top-level test.step() count ` +
        `(${test.testSteps.length}) does not match squash_step_count annotation ` +
        `(${test.expectedStepCount}).`;
      if (strict) throw new Error(message);
      logWarn(`${message} Skipping test_steps for this test.`);
      prepared.push({ ...test, testSteps: [] });
      continue;
    }

    if (validateAgainstSquash && config && test.testCaseId) {
      const squashStepCount = await getSquashTestCaseStepCount(config, test.testCaseId);
      if (
        squashStepCount !== undefined &&
        playwrightStepCount > 0 &&
        playwrightStepCount !== squashStepCount
      ) {
        const message =
          `[Squash TM] ${test.reference} (TC ${test.testCaseId}): Playwright step count ` +
          `(${playwrightStepCount}) does not match Squash TM manual steps (${squashStepCount}).`;
        if (strict) throw new Error(message);
        logWarn(`${message} Skipping test_steps for this test.`);
        prepared.push({ ...test, testSteps: [] });
        continue;
      }
    }

    if (playwrightStepCount === 0) {
      prepared.push({ ...test, testSteps });
      continue;
    }

    logInfo(
      `[Squash TM] ${test.reference}: importing ${playwrightStepCount} test step result(s).`,
    );
    prepared.push({ ...test, testSteps });
  }

  return prepared;
}

async function getSquashTestCaseStepCount(
  config: PublisherConfig,
  testCaseId: number,
): Promise<number | undefined> {
  // Avoid brittle fields= filters that return HTTP 400 on some Squash versions.
  const response = await fetchWithRetry(
    buildApiUrl(config.baseUrl, `test-cases/${testCaseId}`),
    {
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        Accept: 'application/json',
      },
    },
  );
  const body = await response.text();
  if (!response.ok) {
    logWarn(
      `[Squash TM] Could not read test case ${testCaseId} steps: HTTP ${response.status} ` +
        `${body.slice(0, 200)}. Falling back to annotation step count only.`,
    );
    return undefined;
  }

  try {
    return countSquashTestCaseSteps(JSON.parse(body) as unknown);
  } catch (error: unknown) {
    logWarn(
      `[Squash TM] Could not parse test case ${testCaseId} steps: ${getErrorMessage(error)}`,
    );
    return undefined;
  }
}

function countSquashTestCaseSteps(value: unknown): number {
  const root = asObject(value);
  if (!root) return 0;

  const directSteps = asArray(root.steps);
  if (directSteps.length > 0) return directSteps.length;

  const embedded = asObject(root._embedded);
  const embeddedSteps = asArray(embedded?.steps);
  if (embeddedSteps.length > 0) return embeddedSteps.length;

  return 0;
}

function mergeCollectedTests(tests: CollectedTest[]): CollectedTest[] {
  const merged = new Map<string, CollectedTest>();

  for (const test of tests) {
    const key = `${test.reference}\u0000${test.datasetName || ''}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...test });
      continue;
    }

    existing.status = combineStatuses(existing.status, test.status);
    existing.duration += test.duration;
    existing.failureDetails = uniqueStrings([
      ...existing.failureDetails,
      ...test.failureDetails,
    ]);
    existing.attachments.push(...test.attachments);
    existing.testSteps.push(...test.testSteps);
    existing.testCaseId = existing.testCaseId ?? test.testCaseId;
    existing.file = existing.file ?? test.file;
    existing.expectedStepCount = existing.expectedStepCount ?? test.expectedStepCount;
  }

  return [...merged.values()];
}

function combineStatuses(first: SquashStatus, second: SquashStatus): SquashStatus {
  const statuses = [first, second];
  if (statuses.includes('FAILURE')) return 'FAILURE';
  if (statuses.includes('CANCELLED')) return 'CANCELLED';
  if (statuses.includes('BLOCKED')) return 'BLOCKED';
  if (statuses.includes('SUCCESS')) return 'SUCCESS';
  if (statuses.includes('SKIPPED')) return 'SKIPPED';
  if (statuses.includes('RUNNING')) return 'RUNNING';
  return 'READY';
}

function buildSquashPayload(
  tests: CollectedTest[],
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): SquashPayload {
  const suiteAttachments = getSuiteAttachments(reportRunDir, attachmentPolicy);
  const importSteps = envFlag('SQUASH_TM_IMPORT_STEPS');

  return {
    automated_test_suite: suiteAttachments.length > 0
      ? { attachments: suiteAttachments }
      : undefined,
    tests: tests.map((test) => ({
      reference: test.reference,
      dataset_name: test.datasetName,
      status: test.status,
      duration: test.duration > 0 ? Math.round(test.duration) : undefined,
      failure_details: test.failureDetails.length > 0 ? test.failureDetails : undefined,
      attachments: test.attachments.length > 0 ? test.attachments : undefined,
      test_steps:
        importSteps && test.testSteps.length > 0 ? test.testSteps : undefined,
    })),
  };
}

function getSuiteAttachments(
  reportRunDir: string,
  attachmentPolicy: AttachmentPolicy,
): SquashAttachment[] {
  // Only the tiny run pointer — junit/media stay on GitHub (playwright-report artifact).
  void reportRunDir;
  const githubRunAttachment = createTextAttachment(
    'github-run.txt',
    getGithubRunSummary(),
    attachmentPolicy.suiteExtensions,
    attachmentPolicy.maxBytes,
  );
  return githubRunAttachment ? [githubRunAttachment] : [];
}

function getGithubRunUrl(): string | undefined {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  if (!server || !repo || !runId) return undefined;
  return `${server}/${repo}/actions/runs/${runId}`;
}

function getPlaywrightReportArtifactName(): string {
  const shard = (process.env.SHARD || '').trim();
  return shard ? `playwright-report-s${shard}` : 'playwright-report';
}

/** One-liner for failure_details (Comments are not in POST /import/results). */
function getGithubRunReportHint(): string | undefined {
  const runUrl = getGithubRunUrl();
  if (!runUrl) return undefined;
  return (
    `Playwright HTML report: ${runUrl} → Artifacts → ${getPlaywrightReportArtifactName()}`
  );
}

function getGithubRunSummary(): string {
  const runUrl = getGithubRunUrl();
  const artifact = getPlaywrightReportArtifactName();
  const lines = [
    'OpenProject E2E — debug artifacts live on GitHub, not in Squash attachments.',
    '',
    runUrl ? `GitHub run: ${runUrl}` : 'GitHub run: (not a GitHub Actions run)',
    `Playwright HTML report artifact: ${artifact}`,
    '',
    `repository=${process.env.GITHUB_REPOSITORY || ''}`,
    `workflow=${process.env.GITHUB_WORKFLOW || ''}`,
    `run_id=${process.env.GITHUB_RUN_ID || ''}`,
    `run_attempt=${process.env.GITHUB_RUN_ATTEMPT || ''}`,
    `sha=${process.env.GITHUB_SHA || ''}`,
    `ref=${process.env.GITHUB_REF || ''}`,
    `shard=${process.env.SHARD || ''}`,
    `shard_total=${process.env.SHARD_TOTAL || ''}`,
  ];

  return `${lines.join('\n')}\n`;
}

function createFileAttachment(
  filePath: string,
  attachmentName: string,
  allowedExtensions: Set<string>,
  maxBytes: number,
): SquashAttachment | undefined {
  if (!fs.existsSync(filePath)) return undefined;

  const extension = path.extname(attachmentName).replace('.', '').toLowerCase();
  if (squashBlockedAttachmentExtensions.has(extension)) {
    logWarn(
      `[Squash TM] Skipping Playwright media/trace attachment (kept in HTML report only): ${attachmentName}`,
    );
    return undefined;
  }
  if (!allowedExtensions.has(extension)) {
    logWarn(`[Squash TM] Skipping unsupported attachment extension: ${attachmentName}`);
    return undefined;
  }

  const stat = fs.statSync(filePath);
  if (stat.size > maxBytes) {
    logWarn(
      `[Squash TM] Skipping attachment over ${maxBytes} bytes: ${attachmentName}`,
    );
    return undefined;
  }

  return {
    name: attachmentName,
    content: fs.readFileSync(filePath).toString('base64'),
  };
}

function createTextAttachment(
  attachmentName: string,
  content: string,
  allowedExtensions: Set<string>,
  maxBytes: number,
): SquashAttachment | undefined {
  const extension = path.extname(attachmentName).replace('.', '').toLowerCase();
  if (squashBlockedAttachmentExtensions.has(extension)) return undefined;
  if (!allowedExtensions.has(extension)) return undefined;

  const buffer = Buffer.from(content, 'utf8');
  if (buffer.byteLength > maxBytes) return undefined;

  return {
    name: attachmentName,
    content: buffer.toString('base64'),
  };
}

function getAttachmentPolicy(): AttachmentPolicy {
  const suiteExtensions = parseExtensionSet(
    process.env.SQUASH_TM_SUITE_ATTACHMENT_EXTENSIONS ||
      process.env.SQUASH_TM_ATTACHMENT_EXTENSIONS ||
      'txt,html,xml,doc',
  );
  const testExtensions = parseExtensionSet(
    process.env.SQUASH_TM_TEST_ATTACHMENT_EXTENSIONS ||
      defaultTestAttachmentExtensions,
  );
  const configuredMaxBytes = parsePositiveInteger(
    process.env.SQUASH_TM_ATTACHMENT_MAX_BYTES,
  );

  return {
    suiteExtensions,
    testExtensions,
    maxBytes: configuredMaxBytes ?? defaultAttachmentMaxBytes,
  };
}

function parseExtensionSet(value: string): Set<string> {
  return new Set(
    value
      .split(',')
      .map((extension) => extension.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean),
  );
}

function getPublisherConfig(skipMissingAuth: boolean): PublisherConfig | undefined {
  const baseUrl = (process.env.SQUASH_TM_URL || defaultSquashTmUrl).trim();
  const apiToken = (process.env.SQUASH_TM_API_TOKEN || '').trim();
  const iterationId = (process.env.SQUASH_TM_ITERATION_ID || '').trim();
  const missing = [
    apiToken ? undefined : 'SQUASH_TM_API_TOKEN',
    iterationId ? undefined : 'SQUASH_TM_ITERATION_ID',
  ].filter((name): name is string => Boolean(name));

  // CI sets SKIP_MISSING_AUTH so ad-hoc runs without iteration/token stay green.
  if (missing.length > 0 && skipMissingAuth) {
    logWarn(`[Squash TM] Missing ${missing.join(', ')}. Skipping publish.`);
    return undefined;
  }

  if (missing.length > 0) {
    throw new Error(`[Squash TM] Missing ${missing.join(', ')}.`);
  }

  return { baseUrl, apiToken, iterationId };
}

async function syncIterationTestPlan(
  config: PublisherConfig,
  tests: CollectedTest[],
): Promise<void> {
  const testCaseIds = uniqueNumbers(
    tests.map((test) => test.testCaseId).filter((id): id is number => Boolean(id)),
  );
  if (testCaseIds.length === 0) {
    logWarn('[Squash TM] No Squash test case IDs found; cannot sync iteration test plan.');
    return;
  }

  const existingIds = await getIterationTestPlanCaseIds(config);
  for (const testCaseId of testCaseIds) {
    if (existingIds.has(testCaseId)) {
      logInfo(`[Squash TM] Test case ${testCaseId} is already in the iteration test plan.`);
      continue;
    }

    await addTestCaseToIteration(config, testCaseId);
    logInfo(`[Squash TM] Added test case ${testCaseId} to iteration ${config.iterationId}.`);
  }
}

async function getIterationTestPlanCaseIds(config: PublisherConfig): Promise<Set<number>> {
  const response = await fetchWithRetry(
    buildApiUrl(config.baseUrl, `iterations/${config.iterationId}/test-plan?size=1000`),
    {
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        Accept: 'application/json',
      },
    },
  );
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `[Squash TM] Failed to read iteration test plan: HTTP ${response.status} ${body}`,
    );
  }

  return extractTestCaseIds(body ? JSON.parse(body) as unknown : undefined);
}

async function addTestCaseToIteration(
  config: PublisherConfig,
  testCaseId: number,
): Promise<void> {
  const response = await fetchWithRetry(
    buildApiUrl(config.baseUrl, `iterations/${config.iterationId}/test-plan`),
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        _type: 'test-plan-item',
        test_case: {
          _type: 'test-case',
          id: testCaseId,
        },
      }),
    },
  );

  const body = await response.text();
  if (response.ok) return;

  if (response.status === 409 || body.toLowerCase().includes('already')) {
    logWarn(
      `[Squash TM] Test case ${testCaseId} already appears to be in iteration ` +
        `${config.iterationId}; continuing.`,
    );
    return;
  }

  throw new Error(
    `[Squash TM] Failed to add test case ${testCaseId} to iteration ${config.iterationId}: ` +
      `HTTP ${response.status} ${body}`,
  );
}

async function publishResults(
  config: PublisherConfig,
  payload: SquashPayload,
  compactBody = JSON.stringify(payload),
): Promise<void> {
  const url = buildApiUrl(config.baseUrl, `import/results/${config.iterationId}`);
  logInfo(`[Squash TM] Publishing ${Buffer.byteLength(compactBody, 'utf8')} byte payload to ${url}`);
  const response = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: compactBody,
  });
  const responseBody = await response.text();

  if (response.ok) {
    logInfo(`[Squash TM] Results imported into iteration ${config.iterationId}.`);
    return;
  }

  throw new Error(
    `[Squash TM] Import failed: HTTP ${response.status} ${response.statusText}` +
      (responseBody ? `\n${responseBody}` : ''),
  );
}

async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= fetchMaxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });

      if (response.status >= 500 && attempt < fetchMaxAttempts) {
        logWarn(
          `[Squash TM] HTTP ${response.status} from ${url}; retrying ` +
            `(${attempt}/${fetchMaxAttempts})`,
        );
        await delay(500 * 2 ** (attempt - 1));
        continue;
      }

      return response;
    } catch (error: unknown) {
      lastError = error;
      if (attempt === fetchMaxAttempts) break;

      logWarn(
        `[Squash TM] Request failed for ${url}: ${getErrorMessage(error)}; ` +
          `retrying (${attempt}/${fetchMaxAttempts})`,
      );
      await delay(500 * 2 ** (attempt - 1));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`[Squash TM] Request failed for ${url}: ${getErrorMessage(lastError)}`);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildApiUrl(baseUrl: string, endpoint: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanEndpoint = endpoint.replace(/^\/+/, '');
  const apiBase = cleanBase.endsWith('/api/rest/latest')
    ? cleanBase
    : `${cleanBase}/api/rest/latest`;

  return `${apiBase}/${cleanEndpoint}`;
}

function extractTestCaseIds(value: unknown): Set<number> {
  const ids = new Set<number>();
  const object = asObject(value);
  const embedded = asObject(object?._embedded);
  const items = asArray(embedded?.['test-plan-items']);

  for (const item of items) {
    const itemObject = asObject(item);
    const referencedTestCase =
      asObject(itemObject?.referenced_test_case) ||
      asObject(itemObject?.test_case) ||
      asObject(itemObject?.testCase);
    const testCaseId = referencedTestCase ? getNumber(referencedTestCase.id) : undefined;
    if (testCaseId !== undefined) ids.add(testCaseId);
  }

  if (ids.size > 0) return ids;

  collectTestCaseIds(value, ids);
  return ids;
}

function collectTestCaseIds(value: unknown, ids: Set<number>): void {
  const object = asObject(value);
  if (object) {
    const type = getString(object._type);
    const id = getNumber(object.id);
    if (type === 'test-case' && id !== undefined) ids.add(id);

    const testCase = asObject(object.test_case) || asObject(object.testCase);
    const testCaseId = testCase ? getNumber(testCase.id) : undefined;
    if (testCaseId !== undefined) ids.add(testCaseId);

    for (const child of Object.values(object)) {
      collectTestCaseIds(child, ids);
    }
    return;
  }

  for (const child of asArray(value)) {
    collectTestCaseIds(child, ids);
  }
}

function getAnnotations(value: unknown): Annotation[] {
  return asArray(value).flatMap((annotation) => {
    const annotationObject = asObject(annotation);
    if (!annotationObject) return [];

    const type = getString(annotationObject.type);
    if (!type) return [];

    return [{
      type,
      description: getString(annotationObject.description),
    }];
  });
}

function getAnnotationDescription(
  annotations: Annotation[],
  type: string,
): string | undefined {
  return annotations.find((annotation) => annotation.type === type)?.description;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function getNonNegativeNumber(value: unknown): number {
  const number = getNumber(value);
  return number !== undefined && number > 0 ? number : 0;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegativeInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function envFlag(name: string): boolean {
  const value = (process.env[name] || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
}

function summarizeStatuses(tests: SquashTestResult[]): string {
  const counts = new Map<SquashStatus, number>();
  for (const test of tests) {
    counts.set(test.status, (counts.get(test.status) || 0) + 1);
  }

  return [...counts.entries()]
    .map(([status, count]) => `${count} ${status.toLowerCase()}`)
    .join(', ') || '0 results';
}

function limitText(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function safeJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch (error: unknown) {
    logWarn('[Squash TM] Failed to stringify Playwright error:', getErrorMessage(error));
    return undefined;
  }
}

main().catch((error: unknown) => {
  logError(getErrorMessage(error));
  process.exit(1);
});

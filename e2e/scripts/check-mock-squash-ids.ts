import assert from 'node:assert/strict';
import { isMockSquashTestCaseId } from '../utils/squash-metadata';

assert.equal(isMockSquashTestCaseId(2276), false);
assert.equal(isMockSquashTestCaseId(989999), false);
assert.equal(isMockSquashTestCaseId(990000), true);
assert.equal(isMockSquashTestCaseId(990008), true);
assert.equal(isMockSquashTestCaseId(undefined), false);
console.log('mock squash id guard ok');

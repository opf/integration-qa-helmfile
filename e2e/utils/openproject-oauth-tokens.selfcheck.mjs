#!/usr/bin/env node
/**
 * Contract check for SSH kubectl remote argv quoting (mirrors buildRailsRunnerArgv).
 * Run: node e2e/utils/openproject-oauth-tokens.selfcheck.mjs
 */
import assert from 'node:assert/strict';

function shellSingleQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildSshRemoteKubectl(ruby, namespace) {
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
  return `kubectl ${kubectlArgs.map(shellSingleQuote).join(' ')}`;
}

const remote = buildSshRemoteKubectl("puts 'x'", 'pp-e2e-1-1');
assert.equal(
  remote,
  "kubectl '-n' 'pp-e2e-1-1' 'exec' 'deploy/openproject-web' '-c' 'openproject' '--' 'bundle' 'exec' 'rails' 'runner' 'puts '\\''x'\\'''",
);
assert.doesNotMatch(buildSshRemoteKubectl('puts 1', 'opnc'), /;/);
console.log('openproject-oauth-tokens.selfcheck.mjs OK');

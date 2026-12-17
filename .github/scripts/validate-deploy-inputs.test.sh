#!/usr/bin/env bash
# Assert validate-deploy-inputs accepts downloadable releases including nightlies.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/.github/scripts/validate-deploy-inputs.sh"

fail() { echo "[FAIL] $*" >&2; exit 1; }
pass() { echo "[OK] $*"; }

# Nightlies are real GitHub release artifacts; do not require a branch at validate time.
grep -Fq 'Non-semver integration_openproject version' "${SCRIPT}" \
  && fail "validate-deploy-inputs.sh must not reject nightlies when a release artifact exists" || true
grep -Fq 'integration_openproject_release_exists' "${SCRIPT}" \
  || fail "validate-deploy-inputs.sh must resolve IO via release artifact existence"
pass "nightly IO versions allowed when release exists"

echo "[PASS] validate-deploy-inputs"

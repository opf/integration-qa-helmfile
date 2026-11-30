#!/usr/bin/env bash
# Assert resolveSetupMethod() fall-through matches Helm default (oauth2).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONFIG_TS="${ROOT}/e2e/utils/config.ts"
HELM_DEFAULT="${ROOT}/environments/default/config.yaml"

fail() { echo "[FAIL] $*" >&2; exit 1; }
pass() { echo "[OK] $*"; }

grep -q "setupMethod: 'oauth2'" "${HELM_DEFAULT}" \
  || fail "environments/default/config.yaml must default setupMethod to oauth2"

# Fall-through is the last bare return inside resolveSetupMethod (before the next export/const).
fn_body="$(
  sed -n '/export function resolveSetupMethod/,/^export \|^const \|^function /p' "${CONFIG_TS}" \
    | sed '$d'
)"
echo "${fn_body}" | grep -q "return 'oauth2'" \
  || fail "resolveSetupMethod() must fall through to return 'oauth2'"
# Guard against accidentally leaving the old default elsewhere in the function.
if echo "${fn_body}" | grep -q "return 'sso-external'"; then
  fail "resolveSetupMethod() still returns 'sso-external'"
fi
pass "resolveSetupMethod() default is oauth2 (matches Helm)"

echo "[PASS] config setupMethod default contract"

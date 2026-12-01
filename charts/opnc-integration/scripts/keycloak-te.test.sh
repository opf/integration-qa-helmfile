#!/usr/bin/env bash
# Fixture-driven checks for inject_standard_token_exchange_attrs + secret JSON (keycloak.sh).
# Keep the inject_* body in sync with charts/opnc-integration/scripts/keycloak.sh.
set -euo pipefail

fail() { echo "[FAIL] $*" >&2; exit 1; }
pass() { echo "[OK] $*"; }

command -v jq >/dev/null 2>&1 || fail "jq required for keycloak-te tests"

# Mirror of keycloak.sh inject_standard_token_exchange_attrs (jq).
inject_standard_token_exchange_attrs() {
  body="$1"
  printf '%s' "${body}" | jq -c '
    if (.attributes // {})["standard.token.exchange.enabled"] then .
    else .attributes = ((.attributes // {}) + {
      "standard.token.exchange.enabled": "true",
      "standard.token.exchange.enableRefreshRequestedTokenType": "SAME_SESSION"
    })
    end'
}

assert_json() {
  local label="$1"
  local json="$2"
  jq -e . >/dev/null <<<"${json}" || fail "${label}: invalid JSON: ${json}"
}

empty_attrs='{"id":"abc","clientId":"nextcloud","attributes":{}}'
got="$(inject_standard_token_exchange_attrs "${empty_attrs}")"
assert_json "empty attributes" "${got}"
printf '%s' "${got}" | jq -e '.attributes["standard.token.exchange.enabled"] == "true"' >/dev/null \
  || fail "empty attributes: TE key missing"
pass "empty attributes:{}"

populated='{"id":"abc","attributes":{"oauth2.device.authorization.grant.enabled":"true"}}'
got="$(inject_standard_token_exchange_attrs "${populated}")"
assert_json "populated attributes" "${got}"
printf '%s' "${got}" | jq -e '.attributes["oauth2.device.authorization.grant.enabled"] == "true"' >/dev/null \
  || fail "populated attributes: preserved device grant"
pass "populated attributes"

already='{"id":"abc","attributes":{"standard.token.exchange.enabled":"true"}}'
got="$(inject_standard_token_exchange_attrs "${already}")"
printf '%s' "${got}" | jq -e '.attributes["standard.token.exchange.enabled"] == "true"' >/dev/null \
  || fail "already-set TE should remain"
pass "already has TE attrs"

# Passwords/secrets with quotes must round-trip through jq --arg (TA-71).
weird_pass='p"ass\word'
user_json="$(
  jq -n --arg password "${weird_pass}" \
    '{credentials:[{type:"password", value:$password, temporary:false}]}'
)"
assert_json "quoted password user body" "${user_json}"
got_pass="$(printf '%s' "${user_json}" | jq -r '.credentials[0].value')"
[[ "${got_pass}" == "${weird_pass}" ]] || fail "password with quotes/backslash mangled"
pass "jq --arg password with quotes"

client_json="$(
  jq -n --arg secret "${weird_pass}" '{id:"c1",secret:"old"}' \
    | jq --arg secret "${weird_pass}" '.secret = $secret'
)"
assert_json "quoted secret client body" "${client_json}"
got_secret="$(printf '%s' "${client_json}" | jq -r '.secret')"
[[ "${got_secret}" == "${weird_pass}" ]] || fail "client secret with quotes mangled"
pass "jq --arg client secret with quotes"

ROOT="$(cd "$(dirname "$0")" && pwd)"
grep -q 'jq -n' "${ROOT}/keycloak.sh" || fail "keycloak.sh must build JSON with jq -n"
grep -q 'COMMON_USER_ATTRIBUTES' "${ROOT}/keycloak.sh" && fail "keycloak.sh must not shell-concat COMMON_USER_ATTRIBUTES" || true
pass "keycloak.sh uses jq for secret JSON"

echo "[PASS] keycloak-te"

#!/usr/bin/env bash
# Assert in-cluster API gate + identity URL rewrite helpers.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=setup-integration.sh
source "${ROOT}/setup-integration.sh"

fail() { echo "[FAIL] $*" >&2; exit 1; }
pass() { echo "[OK] $*"; }

should_use_incluster_api "http://nextcloud/status.php" || fail "http wait URL should enable in-cluster API"
if should_use_incluster_api "https://nextcloud.example/status.php"; then
  fail "https wait URL should not enable in-cluster API"
fi
if should_use_incluster_api ""; then
  fail "empty wait URL should not enable in-cluster API"
fi
pass "should_use_incluster_api gate"

tmp="$(mktemp)"
trap 'rm -f "${tmp}" "${tmp}.bak"' EXIT

cat >"${tmp}" <<'EOF'
  "redirectUri": "$OP_HOST/*",
      "href": "${NC_HOST}"
    "openproject_instance_url": "$OP_HOST",
      "href":"${NEXTCLOUD_HOST}"
    "openproject_instance_url":"${OPENPROJECT_HOST}",
      "href": "urn:openproject-org:api:v3:storages:Nextcloud"
EOF

USE_INCLUSTER_API=false
NC_PUBLIC='https://nc.example'
OP_PUBLIC='https://op.example'
patch_integration_script_public_identity "${tmp}"
grep -q '\$OP_HOST' "${tmp}" || fail "rewrite must no-op when USE_INCLUSTER_API=false"
pass "identity rewrite no-op when disabled"

USE_INCLUSTER_API=true
patch_integration_script_public_identity "${tmp}"
grep -Fq '"redirectUri": "https://op.example/*"' "${tmp}" || fail "oidc redirectUri not rewritten"
grep -Fq '"href": "https://nc.example"' "${tmp}" || fail "oidc storage href not rewritten"
grep -Fq '"openproject_instance_url": "https://op.example"' "${tmp}" || fail "oidc openproject_instance_url not rewritten"
grep -Fq '"href":"https://nc.example"' "${tmp}" || fail "oauth2 storage href not rewritten"
grep -Fq '"openproject_instance_url":"https://op.example"' "${tmp}" || fail "oauth2 openproject_instance_url not rewritten"
grep -Fq '"href": "urn:openproject-org:api:v3:storages:Nextcloud"' "${tmp}" || fail "non-identity href was rewritten"
pass "identity rewrite to public HTTPS"

# Fail closed when sed finds nothing (upstream field rename).
drift="$(mktemp)"
echo 'no identity fields here' >"${drift}"
USE_INCLUSTER_API=true
NC_PUBLIC='https://nc.example'
OP_PUBLIC='https://op.example'
if patch_integration_script_public_identity "${drift}"; then
  rm -f "${drift}"
  fail "identity rewrite must fail when public hosts are missing from script"
fi
rm -f "${drift}"
pass "identity rewrite fails closed on drift"

# Pin setup scripts to the installed app's Git tag (semver or nightly); never silent master.
grep -Fq 'script_ref="master"' "${ROOT}/setup-integration.sh" \
  && fail "setup-integration.sh must not fall back to master without INTEGRATION_APP_GIT_BRANCH" || true
grep -Fq 'script_ref="v${app_version#v}"' "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must map installed version to Git tag v\$version (covers nightlies)"
pass "version maps to v-prefixed Git tag; no bare master fallback"

# AMPF: OpenProject-group subadmin only (no NC admin membership — that hid NEX-738).
grep -Fxq "    ensure_openproject_ampf_privileges" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must call ensure_openproject_ampf_privileges"
grep -Fq 'export SETUP_PROJECT_FOLDER="${SETUP_PROJECT_FOLDER:-true}"' "${ROOT}/setup-integration.sh" \
  || fail "SETUP_PROJECT_FOLDER must default from env (integration.setupProjectFolder)"
grep -Fq 'if [[ "$SETUP_PROJECT_FOLDER" == "true" ]]; then' "${ROOT}/setup-integration.sh" \
  || fail "AMPF privileges must only be ensured when SETUP_PROJECT_FOLDER=true"
grep -Fq "users/OpenProject/subadmins" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh missing OpenProject → OpenProject-group subadmin grant"
grep -Fq "groupid=OpenProject" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh missing groupid=OpenProject for subadmin"
if grep -Fq "groupid=admin" "${ROOT}/setup-integration.sh"; then
  fail "setup-integration.sh must not add OpenProject to Nextcloud admin group"
fi
if grep -Fq "users/OpenProject/groups" "${ROOT}/setup-integration.sh"; then
  fail "setup-integration.sh must not POST OpenProject into NC groups (admin escalation)"
fi
# OCS 102 = group missing; must not be treated as success.
if grep -Fq '<statuscode>102</statuscode>' "${ROOT}/setup-integration.sh"; then
  fail "setup-integration.sh must not treat OCS 102 as success"
fi
grep -Fq '<statuscode>100</statuscode>' "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must require OCS 100 for AMPF privilege grants"
pass "AMPF OpenProject-group subadmin only (no admin escalation)"

# sso-external: TE on for manual stacks, off (OP login token) for E2E stacks.
grep -Fq 'SSO_TOKEN_EXCHANGE="${SSO_TOKEN_EXCHANGE:-true}"' "${ROOT}/setup-integration.sh" \
  || fail "SSO_TOKEN_EXCHANGE must default to true"
grep -Fq 'if [[ "$SSO_TOKEN_EXCHANGE" == "true" ]]; then' "${ROOT}/setup-integration.sh" \
  || fail "sso-external must branch on SSO_TOKEN_EXCHANGE"
grep -Fq 'NC_INTEGRATION_TOKEN_EXCHANGE=true' "${ROOT}/setup-integration.sh" \
  || fail "TE branch must enable NC token exchange"
grep -Fq 'OP_STORAGE_AUDIENCE=nextcloud' "${ROOT}/setup-integration.sh" \
  || fail "TE branch must set OP storage audience"
grep -Fq 'NC_INTEGRATION_TOKEN_EXCHANGE=false' "${ROOT}/setup-integration.sh" \
  || fail "non-TE branch must disable NC token exchange"
grep -Fq 'OP_USE_LOGIN_TOKEN=true' "${ROOT}/setup-integration.sh" \
  || fail "non-TE branch must use the OpenProject login token"
pass "sso-external token exchange switch"

# Upstream OIDC script runs unpatched (v3.3.0+ already checks status:true).
if grep -Fq 'patch_integration_oidc_setup_script' "${ROOT}/setup-integration.sh"; then
  fail "setup-integration.sh must not rewrite integration_oidc_setup.sh success checks"
fi
pass "no OIDC setup success-check rewrite"

echo "[PASS] setup-integration in-cluster helpers"

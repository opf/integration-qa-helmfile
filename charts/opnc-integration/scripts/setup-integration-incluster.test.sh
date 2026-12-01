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

# No silent master fallback for non-semver app versions.
grep -Fq 'script_ref="master"' "${ROOT}/setup-integration.sh" \
  && fail "setup-integration.sh must not fall back to master without INTEGRATION_APP_GIT_BRANCH" || true
grep -Fq 'Non-semver integration_openproject version' "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must error on non-semver without INTEGRATION_APP_GIT_BRANCH"
pass "no bare master script_ref fallback"

# NC 35 AMPF: OpenProject must join admin group (subadmin alone → OCS 104).
grep -Fq "users/OpenProject/groups" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh missing OpenProject → admin group grant"
grep -Fq "groupid=admin" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh missing groupid=admin for AMPF privileges"
grep -Fxq "ensure_openproject_ampf_privileges" "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must call ensure_openproject_ampf_privileges"
# OCS 102 = group missing; must not be treated as success.
if grep -Fq '<statuscode>102</statuscode>' "${ROOT}/setup-integration.sh"; then
  fail "setup-integration.sh must not treat OCS 102 as success"
fi
grep -Fq '<statuscode>100</statuscode>' "${ROOT}/setup-integration.sh" \
  || fail "setup-integration.sh must require OCS 100 for AMPF privilege grants"
pass "AMPF admin-group privilege grant present"

echo "[PASS] setup-integration in-cluster helpers"

#!/usr/bin/env bash
# Assert MCP Bob_AI provisioning contract (setup-mcp.rb + setup-job wiring).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
CHART="$ROOT/charts/opnc-integration"
SCRIPT="$CHART/scripts/setup-mcp.rb"
INTEGRATION_SCRIPT="$CHART/scripts/setup-integration.sh"

fail() { echo "[FAIL] $*" >&2; exit 1; }
pass() { echo "[OK] $*"; }

grep -q 'login: "Bob_AI"' "$SCRIPT" || fail "setup-mcp.rb must provision login Bob_AI"
grep -q 'bob.ai@example.net' "$SCRIPT" || fail "setup-mcp.rb must use bob.ai@example.net"
grep -q 'ENV.fetch("MCP_OAUTH_TOKEN")' "$SCRIPT" || fail "setup-mcp.rb must require MCP_OAUTH_TOKEN"
grep -q 'SecureRandom.alphanumeric' "$SCRIPT" || fail "setup-mcp.rb must randomize Bob_AI password"
grep -q 'aA1!' "$SCRIPT" || fail "setup-mcp.rb password must include OP-required character classes"
grep -q 'Password123!' "$SCRIPT" && fail "setup-mcp.rb must not hard-code Bob_AI password" || true
grep -q 'login: "brian"' "$SCRIPT" && fail "setup-mcp.rb must not create OpenProject login brian" || true
grep -q 'brian@example.net' "$SCRIPT" && fail "setup-mcp.rb must not use brian@example.net" || true
grep -q 'brian_mcp_test_token' "$SCRIPT" && fail "setup-mcp.rb must not use old brian_mcp token" || true
grep -q 'Token::API' "$SCRIPT" && fail "setup-mcp.rb must not provision unused Token::API" || true
grep -q 'Doorkeeper::Application' "$SCRIPT" || fail "setup-mcp.rb must provision a Doorkeeper application for MCP tokens"
grep -q 'application_id' "$SCRIPT" || fail "setup-mcp.rb must set application_id on the OAuth token"
grep -q 'update_column' "$SCRIPT" || fail "setup-mcp.rb must update_column the hashed token (bypass token= hashing)"
grep -E '\.token[[:space:]]*=' "$SCRIPT" && fail "setup-mcp.rb must not assign to token= (Doorkeeper hashes the setter)" || true
pass "setup-mcp.rb Bob_AI contract"

# No hard-coded Bob_AI MCP token in chart defaults, templates, values, scripts, or e2e helpers.
HARDCODED_TOKEN='bob_ai_mcp_test_token_1234567890'
for path in \
  "$CHART/templates" \
  "$CHART/values.yaml" \
  "$CHART/scripts" \
  "$ROOT/values" \
  "$ROOT/e2e/utils"
do
  # Exclude this check script: it stores the forbidden string as HARDCODED_TOKEN.
  if grep -rq --exclude='check-mcp-setup.sh' "$HARDCODED_TOKEN" "$path" 2>/dev/null; then
    fail "hard-coded MCP token still present under $path"
  fi
done
pass "no hard-coded Bob_AI MCP token in chart/e2e sources"

grep -q 'ocs/v2.php/cloud/apps/integration_openproject' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh must detect the installed integration app version"
grep -q 'script_ref="v${app_version#v}"' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh must map installed version to Git tag v\$version"
grep -q 'script_ref="master"' "$INTEGRATION_SCRIPT" &&
  fail "setup-integration.sh must not fall back to master without INTEGRATION_APP_GIT_BRANCH" || true
grep -q 'Identity URL rewrite did not apply public hosts' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh must fail closed when identity URL rewrite misses"
grep -q 'INTEGRATION_SETUP_DEBUG:-false' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh must keep secret-bearing debug traces off by default"
grep -q 'patch_integration_oidc_setup_script' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh must patch tagged OIDC setup success checks"
grep -q '"status":true' "$INTEGRATION_SCRIPT" ||
  fail "setup-integration.sh OIDC patch must accept status:true"
pass "integration setup script version and logging guards"

RENDER="$(mktemp)"
trap 'rm -f "$RENDER"' EXIT

helm template mcp-check "$CHART" \
  --set openproject.standalone=false \
  --set setupJob.enabled=true \
  --set setupJob.defer=false \
  --set mcp.enabled=true \
  --set mcp.oauthToken=check-mcp-token-123456 \
  --set adminPassword=admin \
  --set environment.DATABASE_URL=postgres://op:op@db/op \
  --set environment.DATABASE_HOST=db \
  --set xwiki.enabled=false \
  >"$RENDER"

grep -q 'name: mcp-setup' "$RENDER" || fail "rendered setup-job missing mcp-setup initContainer"
grep -q 'name: MCP_OAUTH_TOKEN' "$RENDER" || fail "rendered mcp-setup missing MCP_OAUTH_TOKEN env"
grep -q 'key: mcp-oauth-token' "$RENDER" || fail "rendered mcp-setup must read MCP token from opnc-secrets"
grep -q 'name: opnc-secrets' "$RENDER" || fail "rendered chart missing opnc-secrets"
grep -q 'check-mcp-token-123456' "$RENDER" || fail "rendered opnc-secrets missing oauth token value"
grep -q 'setup-mcp.rb' "$RENDER" || fail "rendered job missing setup-mcp.rb mount"
grep -q 'name: INTEGRATION_APP_GIT_BRANCH' "$RENDER" || fail "rendered setup-job missing integration app branch"
grep -A2 'image: ddev/ddev-utilities' "$RENDER" | grep -q 'imagePullPolicy: IfNotPresent' ||
  fail "setup-integration image must not be pulled again for every retry"
pass "helm template wires MCP_OAUTH_TOKEN and mcp-setup"

# Empty oauthToken → chart still renders a non-empty mcp-oauth-token (randAlphaNum).
helm template mcp-check-random "$CHART" \
  --set openproject.standalone=false \
  --set setupJob.enabled=true \
  --set setupJob.defer=false \
  --set mcp.enabled=true \
  --set mcp.oauthToken= \
  --set adminPassword=admin \
  --set environment.DATABASE_URL=postgres://op:op@db/op \
  --set environment.DATABASE_HOST=db \
  --set xwiki.enabled=false \
  >"$RENDER"
token_value="$(awk '/mcp-oauth-token:/ {gsub(/[" ]/, "", $2); print $2; exit}' "$RENDER")"
[ -n "$token_value" ] || fail "empty oauthToken must render a non-empty mcp-oauth-token"
[ "$token_value" != "$HARDCODED_TOKEN" ] || fail "empty oauthToken must not fall back to hard-coded token"
pass "empty oauthToken renders a generated mcp-oauth-token"

# helm template cannot exercise lookup; require the upgrade-stable reuse path in source.
SECRETS_TPL="$CHART/templates/secrets.yaml"
grep -q 'lookup "v1" "Secret"' "$SECRETS_TPL" || fail "secrets.yaml must lookup existing Secret for MCP token reuse"
grep -q 'opnc-secrets' "$SECRETS_TPL" || fail "secrets.yaml lookup must target opnc-secrets"
grep -q 'mcp-oauth-token' "$SECRETS_TPL" || fail "secrets.yaml must reuse mcp-oauth-token from existing Secret"
grep -q 'randAlphaNum' "$SECRETS_TPL" || fail "secrets.yaml must generate mcp-oauth-token with randAlphaNum when missing"
pass "secrets.yaml keeps lookup + randAlphaNum MCP token path"

helm template mcp-check-off "$CHART" \
  --set openproject.standalone=false \
  --set setupJob.enabled=true \
  --set setupJob.defer=false \
  --set mcp.enabled=false \
  --set environment.DATABASE_URL=postgres://op:op@db/op \
  --set environment.DATABASE_HOST=db \
  --set xwiki.enabled=false \
  | grep -q 'name: mcp-setup' && fail "mcp.enabled=false must omit mcp-setup" || true
pass "mcp.enabled=false omits mcp-setup"

helm template mcp-check-standalone "$CHART" \
  --set openproject.standalone=true \
  --set setupJob.enabled=true \
  --set setupJob.defer=false \
  --set mcp.enabled=true \
  --set mcp.oauthToken=check-mcp-token-123456 \
  --set adminPassword=admin \
  --set environment.DATABASE_URL=postgres://op:op@db/op \
  --set environment.DATABASE_HOST=db \
  --set xwiki.enabled=false \
  >"$RENDER"
grep -q 'name: mcp-setup' "$RENDER" || fail "standalone must still render mcp-setup"
grep -q 'name: setup-integration' "$RENDER" && fail "standalone must omit setup-integration" || true
grep -q 'name: setup-complete' "$RENDER" || fail "standalone must render setup-complete main container"
pass "standalone keeps mcp-setup, skips integration"

helm template mcp-check-source "$CHART" \
  --set openproject.standalone=false \
  --set setupJob.enabled=true \
  --set setupJob.defer=false \
  --set mcp.enabled=true \
  --set mcp.oauthToken=check-mcp-token-123456 \
  --set adminPassword=admin \
  --set environment.DATABASE_URL=postgres://op:op@db/op \
  --set environment.DATABASE_HOST=db \
  --set xwiki.enabled=false \
  --set openproject.gitSourceBranch=poc/test-management \
  --set openproject.customSourceMountPath=/home/app/openproject \
  >"$RENDER"
grep -qE 'workingDir: "?/home/app/openproject"?' "$RENDER" ||
  fail "git source mcp-setup must set workingDir to customSourceMountPath"
grep -A20 'name: mcp-setup' "$RENDER" | grep -q 'entrypoint-slim.sh' ||
  fail "git source mcp-setup must run via entrypoint-slim.sh"
grep -A25 'name: mcp-setup' "$RENDER" | grep -q 'bin/rails' ||
  fail "git source mcp-setup must use bin/rails (not bundle exec rails)"
grep -A60 'name: mcp-setup' "$RENDER" | grep -q 'name: BUNDLE_PATH' ||
  fail "git source mcp-setup must set BUNDLE_PATH to the source vendor/bundle"
grep -A60 'name: mcp-setup' "$RENDER" | grep -q 'name: empty-app-dir' ||
  fail "git source mcp-setup must mount emptyDir over /app"
grep -A20 'name: mcp-setup' "$RENDER" | grep -q 'runAsUser: 1000' ||
  fail "git source mcp-setup must run as uid 1000 (entrypoint root branch needs gosu)"
pass "git source mcp-setup uses source workingDir + bin/rails + BUNDLE_PATH"

echo "[PASS] MCP Bob_AI setup check"

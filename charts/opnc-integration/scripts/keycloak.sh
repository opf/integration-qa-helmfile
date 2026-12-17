#!/bin/sh
# Realm bootstrap for the Keycloak sidecar (main container runs start against Postgres).
# Talks to Keycloak on localhost:8080 (shared pod network).
# Creates realm/users/clients if missing, then always resets passwords and client secrets
# from env so secret rotation works without wiping kc-postgresql.
# Invoked as /bin/sh (setup image); keep POSIX — no bash arrays.
# Passwords/secrets enter JSON only via jq --arg (setup image must provide jq).

set -eu

# From secretKeyRef / chart env — no soft defaults (missing secrets fail the pod).
: "${KC_BOOTSTRAP_ADMIN_USERNAME:?KC_BOOTSTRAP_ADMIN_USERNAME is required}"
: "${KC_BOOTSTRAP_ADMIN_PASSWORD:?KC_BOOTSTRAP_ADMIN_PASSWORD is required}"
: "${KC_REALM_USER_PASSWORD:?KC_REALM_USER_PASSWORD is required}"

command -v jq >/dev/null 2>&1 || {
  echo "jq is required to build Keycloak JSON (passwords/secrets)" >&2
  exit 1
}

# true: manual/local stacks (fully configured). false: E2E stacks (customer-minimal, no TE).
KC_STANDARD_TOKEN_EXCHANGE="${KC_STANDARD_TOKEN_EXCHANGE:-true}"

KEYCLOAK_URL="http://127.0.0.1:8080"
echo "Waiting for Keycloak at ${KEYCLOAK_URL}..."
until curl -sf "${KEYCLOAK_URL}/realms/master" >/dev/null; do
  sleep 2
done
echo "Keycloak is up."

echo "Obtaining admin token..."
ADMIN_TOKEN="$(
  curl -sf -X POST "${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "username=${KC_BOOTSTRAP_ADMIN_USERNAME}" \
    -d "password=${KC_BOOTSTRAP_ADMIN_PASSWORD}" \
    -d "grant_type=password" \
    -d "client_id=admin-cli" | jq -r '.access_token // empty'
)"
if [ -z "${ADMIN_TOKEN}" ]; then
  echo "Failed to obtain admin token (rotating PULLPREVIEW_ADMIN_PASSWORD requires wiping kc-postgresql PVC)" >&2
  exit 1
fi

AUTH_H="Authorization: Bearer ${ADMIN_TOKEN}"

echo "Creating realm '${KC_REALM_NAME}'..."
curl -sf -X POST "${KEYCLOAK_URL}/admin/realms" \
  -H "${AUTH_H}" \
  -H "Content-Type: application/json" \
  -d "$(jq -n --arg realm "${KC_REALM_NAME}" '{
    realm: $realm,
    enabled: true,
    registrationEmailAsUsername: false,
    loginWithEmailAllowed: true,
    duplicateEmailsAllowed: false,
    resetPasswordAllowed: true,
    editUsernameAllowed: true,
    bruteForceProtected: true
  }')" || echo "Realm may already exist (continuing)"

# Existing DBs may still have email-as-username; E2E logs in as alice/brian.
realm_body="$(
  curl -sf "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}" -H "${AUTH_H}" \
    | jq '.registrationEmailAsUsername = false'
)"
curl -sf -X PUT "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}" \
  -H "${AUTH_H}" \
  -H "Content-Type: application/json" \
  -d "${realm_body}"
echo "Ensured registrationEmailAsUsername=false"

# First id from a Keycloak list/object response.
json_first_id() {
  jq -r 'if type == "array" then (.[0].id // empty) else (.id // empty) end'
}

create_realm_user() {
  username="$1"
  first_name="$2"
  last_name="$3"
  email="$4"
  body="$(
    jq -n \
      --arg username "${username}" \
      --arg firstName "${first_name}" \
      --arg lastName "${last_name}" \
      --arg email "${email}" \
      --arg password "${KC_REALM_USER_PASSWORD}" \
      '{
        username: $username,
        firstName: $firstName,
        lastName: $lastName,
        email: $email,
        emailVerified: true,
        enabled: true,
        credentials: [{type: "password", value: $password, temporary: false}]
      }'
  )"
  curl -sf -X POST "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users" \
    -H "${AUTH_H}" \
    -H "Content-Type: application/json" \
    -d "${body}" || echo "User ${username} may already exist"
}

echo "Creating users..."
create_realm_user alice Alice Hansen alice@example.com
create_realm_user brian Brian Murphy brian@example.com

resolve_scope_uuid() {
  scope_name="$1"
  curl -sf "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/client-scopes" \
    -H "${AUTH_H}" \
    | jq -r --arg n "${scope_name}" '.[] | select(.name == $n) | .id' | head -n 1
}

# Create-or-find a client scope with an audience mapper for audience_client_id.
ensure_client_scope() {
  scope_name="$1"
  audience_client_id="$2"
  body="$(
    jq -n \
      --arg name "${scope_name}" \
      --arg audience "${audience_client_id}" \
      '{
        name: $name,
        protocol: "openid-connect",
        attributes: {"include.in.token.scope": "true"},
        protocolMappers: [{
          name: ($audience + "_aud_mapper"),
          protocol: "openid-connect",
          protocolMapper: "oidc-audience-mapper",
          config: {
            "included.client.audience": $audience,
            "access.token.claim": "true"
          }
        }]
      }'
  )"
  code="$(
    curl -sS -o /tmp/kc-scope-create.out -w '%{http_code}' -X POST \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/client-scopes" \
      -H "${AUTH_H}" \
      -H "Content-Type: application/json" \
      -d "${body}"
  )"
  if [ "${code}" != "201" ] && [ "${code}" != "409" ]; then
    echo "Failed to create client scope '${scope_name}' (HTTP ${code}): $(cat /tmp/kc-scope-create.out)" >&2
    return 1
  fi
  scope_id="$(resolve_scope_uuid "${scope_name}")"
  if [ -z "${scope_id}" ]; then
    echo "Could not resolve client scope id for '${scope_name}'" >&2
    return 1
  fi
  echo "Ensured client scope '${scope_name}' (${scope_id})" >&2
  printf '%s' "${scope_id}"
}

# Default (not optional): OP/NC tokens must carry the aud mapper without clients asking for the scope.
add_default_scope_to_client() {
  client_uuid="$1"
  scope_uuid="$2"
  label="$3"
  # Drop optional attach if a prior run left it there.
  curl -sS -o /dev/null -X DELETE \
    "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}/optional-client-scopes/${scope_uuid}" \
    -H "${AUTH_H}" || true
  code="$(
    curl -sS -o /tmp/kc-scope-attach.out -w '%{http_code}' -X PUT \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}/default-client-scopes/${scope_uuid}" \
      -H "${AUTH_H}"
  )"
  if [ "${code}" = "204" ]; then
    echo "Attached default scope to ${label}"
    return 0
  fi
  if curl -sf \
    "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}/default-client-scopes" \
    -H "${AUTH_H}" \
    | jq -e --arg id "${scope_uuid}" 'map(.id) | index($id) != null' >/dev/null; then
    echo "Default scope already on ${label}"
    return 0
  fi
  echo "Failed to attach default scope to ${label} (HTTP ${code}): $(cat /tmp/kc-scope-attach.out)" >&2
  return 1
}

reset_user_password() {
  username="$1"
  email="$2"
  first_name="$3"
  last_name="$4"
  # registrationEmailAsUsername realms may store email as username; try both.
  user_id="$(
    curl -sf -G "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users" \
      -H "${AUTH_H}" \
      --data-urlencode "username=${username}" --data-urlencode "exact=true" \
      | json_first_id
  )"
  if [ -z "${user_id}" ]; then
    user_id="$(
      curl -sf -G "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users" \
        -H "${AUTH_H}" \
        --data-urlencode "email=${email}" --data-urlencode "exact=true" \
        | json_first_id
    )"
  fi
  if [ -z "${user_id}" ]; then
    user_id="$(
      curl -sf -G "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users" \
        -H "${AUTH_H}" \
        --data-urlencode "search=${email}" --data-urlencode "max=1" \
        | json_first_id
    )"
  fi
  if [ -z "${user_id}" ]; then
    echo "Could not resolve user id for ${username} (${email})" >&2
    return 1
  fi
  # Force short username when an older realm stored the email as username.
  curl -sf -X PUT \
    "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users/${user_id}" \
    -H "${AUTH_H}" \
    -H "Content-Type: application/json" \
    -d "$(jq -n \
      --arg username "${username}" \
      --arg email "${email}" \
      --arg firstName "${first_name}" \
      --arg lastName "${last_name}" \
      '{
        username: $username,
        email: $email,
        firstName: $firstName,
        lastName: $lastName,
        emailVerified: true,
        enabled: true
      }')"
  curl -sf -X PUT \
    "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/users/${user_id}/reset-password" \
    -H "${AUTH_H}" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg password "${KC_REALM_USER_PASSWORD}" \
      '{type: "password", value: $password, temporary: false}')"
  echo "Reset password for ${username}"
}

echo "Syncing realm user passwords from env..."
reset_user_password alice alice@example.com Alice Hansen
reset_user_password brian brian@example.com Brian Murphy

create_oidc_client() {
  client_id="$1"
  name="$2"
  description="$3"
  secret="$4"
  host="$5"
  body="$(
    jq -n \
      --arg clientId "${client_id}" \
      --arg name "${name}" \
      --arg description "${description}" \
      --arg secret "${secret}" \
      --arg host "${host}" \
      '{
        protocol: "openid-connect",
        clientId: $clientId,
        name: $name,
        description: $description,
        enabled: true,
        publicClient: false,
        clientAuthenticatorType: "client-secret",
        secret: $secret,
        redirectUris: ["https://" + $host + "/*"],
        webOrigins: ["https://" + $host],
        standardFlowEnabled: true,
        directAccessGrantsEnabled: true,
        serviceAccountsEnabled: true,
        attributes: {
          "oauth2.device.authorization.grant.enabled": "true"
        }
      }'
  )"
  curl -sf -X POST "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients" \
    -H "${AUTH_H}" \
    -H "Content-Type: application/json" \
    -d "${body}" || echo "${name} may already exist"
}

echo "Creating clients..."
create_oidc_client \
  "${KC_NEXTCLOUD_CLIENT_ID}" "Nextcloud client" "Client for Nextcloud" \
  "${KC_NEXTCLOUD_CLIENT_SECRET}" "${KC_NEXTCLOUD_CLIENT_HOST}"
create_oidc_client \
  "${KC_OPENPROJECT_CLIENT_ID}" "OpenProject client" "Client for OpenProject" \
  "${KC_OPENPROJECT_CLIENT_SECRET}" "${KC_OPENPROJECT_CLIENT_HOST}"

resolve_client_uuid() {
  client_id="$1"
  curl -sf -G "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients" \
    -H "${AUTH_H}" \
    --data-urlencode "clientId=${client_id}" \
    | json_first_id
}

set_client_secret() {
  client_uuid="$1"
  secret="$2"
  label="$3"
  body="$(
    curl -sf \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" \
      -H "${AUTH_H}" \
      | jq --arg secret "${secret}" '.secret = $secret'
  )"
  code="$(
    curl -sS -o /tmp/kc-client-put.out -w '%{http_code}' -X PUT \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" \
      -H "${AUTH_H}" \
      -H "Content-Type: application/json" \
      -d "${body}"
  )"
  if [ "${code}" != "204" ] && [ "${code}" != "200" ]; then
    echo "Failed to sync client secret for ${label} (HTTP ${code}): $(cat /tmp/kc-client-put.out)" >&2
    return 1
  fi
  echo "Synced client secret for ${label}"
}

# Inject TE attrs into a client JSON body. Keep in sync with keycloak-te.test.sh.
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

# Remove TE attrs so reused kc-postgresql converges to the non-TE E2E stack. Keep in sync with keycloak-te.test.sh.
strip_standard_token_exchange_attrs() {
  body="$1"
  printf '%s' "${body}" | jq -c '
    .attributes = ((.attributes // {})
      | del(.["standard.token.exchange.enabled"], .["standard.token.exchange.enableRefreshRequestedTokenType"]))'
}

# Converge client TE attrs to KC_STANDARD_TOKEN_EXCHANGE (idempotent).
sync_standard_token_exchange() {
  client_uuid="$1"
  label="$2"
  body="$(
    curl -sf \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" \
      -H "${AUTH_H}"
  )"
  if [ "${KC_STANDARD_TOKEN_EXCHANGE}" = "true" ]; then
    new_body="$(inject_standard_token_exchange_attrs "${body}")"
  else
    new_body="$(strip_standard_token_exchange_attrs "${body}")"
  fi
  if [ "$(printf '%s' "${new_body}" | jq -S .)" = "$(printf '%s' "${body}" | jq -S .)" ]; then
    echo "Standard token exchange already ${KC_STANDARD_TOKEN_EXCHANGE} on ${label}"
    return 0
  fi
  code="$(
    curl -sS -o /tmp/kc-te-put.out -w '%{http_code}' -X PUT \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" \
      -H "${AUTH_H}" \
      -H "Content-Type: application/json" \
      -d "${new_body}"
  )"
  if [ "${code}" != "204" ] && [ "${code}" != "200" ]; then
    echo "Failed to set standard token exchange=${KC_STANDARD_TOKEN_EXCHANGE} on ${label} (HTTP ${code}): $(cat /tmp/kc-te-put.out)" >&2
    return 1
  fi
  echo "Set standard token exchange=${KC_STANDARD_TOKEN_EXCHANGE} on ${label}"
}

# E2E WebDAV harness only: ROPC on the nextcloud client + aud=nextcloud on its tokens
# (NC user_oidc rejects ROPC tokens that carry only azp).
ensure_nextcloud_ropc_audience() {
  client_uuid="$1"
  body="$(
    curl -sf "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" -H "${AUTH_H}"
  )"
  if ! printf '%s' "${body}" | jq -e '.directAccessGrantsEnabled == true' >/dev/null; then
    curl -sf -X PUT "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}" \
      -H "${AUTH_H}" -H "Content-Type: application/json" \
      -d "$(printf '%s' "${body}" | jq -c '.directAccessGrantsEnabled = true')"
    echo "Enabled direct access grants on ${KC_NEXTCLOUD_CLIENT_ID}"
  fi
  if curl -sf "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}/protocol-mappers/models" \
    -H "${AUTH_H}" \
    | jq -e --arg aud "${KC_NEXTCLOUD_CLIENT_ID}" \
      'any(.[]; .protocolMapper == "oidc-audience-mapper" and ((.config["included.client.audience"] // "") == $aud or .name == "audience-nextcloud"))' \
      >/dev/null; then
    echo "Audience mapper already on ${KC_NEXTCLOUD_CLIENT_ID}"
    return 0
  fi
  code="$(
    curl -sS -o /tmp/kc-aud-mapper.out -w '%{http_code}' -X POST \
      "${KEYCLOAK_URL}/admin/realms/${KC_REALM_NAME}/clients/${client_uuid}/protocol-mappers/models" \
      -H "${AUTH_H}" -H "Content-Type: application/json" \
      -d "$(jq -n --arg aud "${KC_NEXTCLOUD_CLIENT_ID}" '{
        name: "audience-nextcloud",
        protocol: "openid-connect",
        protocolMapper: "oidc-audience-mapper",
        consentRequired: false,
        config: {
          "included.client.audience": $aud,
          "id.token.claim": "false",
          "access.token.claim": "true",
          "introspection.token.claim": "true"
        }
      }')"
  )"
  if [ "${code}" != "201" ] && [ "${code}" != "409" ]; then
    echo "Failed to add audience mapper to ${KC_NEXTCLOUD_CLIENT_ID} (HTTP ${code}): $(cat /tmp/kc-aud-mapper.out)" >&2
    return 1
  fi
  echo "Added audience mapper to ${KC_NEXTCLOUD_CLIENT_ID}"
}

OP_CLIENT_UUID="$(resolve_client_uuid "${KC_OPENPROJECT_CLIENT_ID}")"
NC_CLIENT_UUID="$(resolve_client_uuid "${KC_NEXTCLOUD_CLIENT_ID}")"

if [ -n "${NC_CLIENT_UUID}" ]; then
  set_client_secret "${NC_CLIENT_UUID}" "${KC_NEXTCLOUD_CLIENT_SECRET}" "${KC_NEXTCLOUD_CLIENT_ID}"
else
  echo "Missing Nextcloud client UUID" >&2
  exit 1
fi
if [ -n "${OP_CLIENT_UUID}" ]; then
  set_client_secret "${OP_CLIENT_UUID}" "${KC_OPENPROJECT_CLIENT_SECRET}" "${KC_OPENPROJECT_CLIENT_ID}"
else
  echo "Missing OpenProject client UUID" >&2
  exit 1
fi

# NC→OP needs api_v3 (aud=openproject); OP→NC Files tab needs add-nc-aud (aud=nextcloud).
echo "Ensuring client scopes api_v3 and add-nc-aud..."
APIV3_SCOPE_ID="$(ensure_client_scope "api_v3" "${KC_OPENPROJECT_CLIENT_ID}")"
NC_AUD_SCOPE_ID="$(ensure_client_scope "add-nc-aud" "${KC_NEXTCLOUD_CLIENT_ID}")"
add_default_scope_to_client "${NC_CLIENT_UUID}" "${APIV3_SCOPE_ID}" "${KC_NEXTCLOUD_CLIENT_ID}"
add_default_scope_to_client "${OP_CLIENT_UUID}" "${NC_AUD_SCOPE_ID}" "${KC_OPENPROJECT_CLIENT_ID}"

echo "Syncing standard token exchange (${KC_STANDARD_TOKEN_EXCHANGE}) on Nextcloud and OpenProject clients..."
sync_standard_token_exchange "${NC_CLIENT_UUID}" "${KC_NEXTCLOUD_CLIENT_ID}"
sync_standard_token_exchange "${OP_CLIENT_UUID}" "${KC_OPENPROJECT_CLIENT_ID}"

ensure_nextcloud_ropc_audience "${NC_CLIENT_UUID}"

echo "Keycloak realm setup complete."
# Readiness marker for the realm-setup probe (shared emptyDir /tmp with keycloak).
touch /tmp/realm-setup-complete
# Keep sidecar alive so the pod does not restart the setup container forever.
exec sleep infinity

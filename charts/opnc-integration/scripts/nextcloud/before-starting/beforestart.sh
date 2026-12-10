#!/bin/bash

set -eo pipefail

WORKING_DIR=$(pwd)
OCC="${OCC:-php occ}"

run_occ() {
    (
        cd /var/www/html
        # shellcheck disable=SC2086
        $OCC "$@"
    )
}

disable_app() {
    local app_name="$1"

    # Fresh previews may not have the app installed yet.
    run_occ app:disable "$app_name" >/dev/null 2>&1 || true
}

wait_for_url() {
    local url="$1"
    local max_retry=60
    local retry=1
    local curl_err=""
    local curl_exit=0

    while [[ $retry -le $max_retry ]]; do
        # -sS keeps curl quiet but still emits the error text we capture on failure.
        if curl_err=$(curl -sSf "$url" 2>&1 >/dev/null); then
            return 0
        else
            curl_exit=$?
        fi
        echo "[INFO] Waiting for '$url' to be ready... (Retry $retry/$max_retry)"
        sleep 5
        ((retry++))
    done

    echo "[ERROR] Timeout waiting for '$url' (last curl exit ${curl_exit}): ${curl_err}"
    return 1
}

###################################
# Enable apps                     #
###################################
OLD_IFS=$IFS
# trim leading and trailing whitespaces
NEXTCLOUD_ENABLE_APPS=$(echo "$NEXTCLOUD_ENABLE_APPS" | xargs)
for app in $NEXTCLOUD_ENABLE_APPS; do
    IFS="@" read -r app_name app_version <<<"$app"

    APP_DIR="custom_apps/$app_name"

    GIT_REPO_URL="https://github.com/nextcloud/$app_name"
    if [[ "$app_name" == "oidc" ]]; then
        GIT_REPO_URL="https://github.com/H2CK/$app_name"
    elif [[ $(curl -s -XHEAD -w "%{http_code}" "https://github.com/nextcloud-releases/$app_name") == 200 ]]; then
        GIT_REPO_URL="https://github.com/nextcloud-releases/$app_name"
    fi

    if [[ -z "$app_version" ]]; then
        disable_app "$app_name"
        rm -rf "$APP_DIR" || true
        echo "[INFO] Installing app '$app_name': latest"
        if ! run_occ app:install --keep-disabled "$app_name"; then
            echo "[INFO] Falling back to enabling existing installation for '$app_name'"
        fi
    elif [[ "$app_version" =~ "git="* ]]; then
        app_branch=${app_version#git=}
        echo "[INFO] Enabling app '$app_name': '$app_branch' branch"
    else
        disable_app "$app_name"
        rm -rf "$APP_DIR" || true
        mkdir -p "$APP_DIR"
        # remove 'v' prefix if exists
        provided_app_version=$app_version
        app_version=${app_version#v}
        echo "[INFO] Enabling app '$app_name': $app_version"
        # https://github.com/nextcloud/integration_openproject/releases/download/v2.8.1/integration_openproject-2.8.1.tar.gz
        # e.g.: https://github.com/nextcloud-releases/user_oidc/releases/download/v7.2.0/user_oidc-v7.2.0.tar.gz
        RELEASE_ARCHIVE_URL="$GIT_REPO_URL/releases/download/v$app_version/$app_name-v$app_version.tar.gz"
        URL1=$RELEASE_ARCHIVE_URL
        if [[ $(curl -s -XHEAD -w "%{http_code}" "$RELEASE_ARCHIVE_URL") == 404 ]]; then
            # try without 'v' prefix
            # e.g.: https://github.com/nextcloud/integration_openproject/releases/download/v2.9.1/integration_openproject-2.9.1.tar.gz
            RELEASE_ARCHIVE_URL="$GIT_REPO_URL/releases/download/v$app_version/$app_name-$app_version.tar.gz"
            URL2=$RELEASE_ARCHIVE_URL
        fi
        if [[ $(curl -s -XHEAD -w "%{http_code}" "$RELEASE_ARCHIVE_URL") == 404 ]]; then
            # try without 'v' prefix
            # e.g.: https://github.com/H2CK/oidc/releases/download/1.8.1/oidc-1.8.1.tar.gz
            RELEASE_ARCHIVE_URL="$GIT_REPO_URL/releases/download/$app_version/$app_name-$app_version.tar.gz"
            URL3=$RELEASE_ARCHIVE_URL
        fi
        if [[ $(curl -s -XHEAD -w "%{http_code}" "$RELEASE_ARCHIVE_URL") == 404 ]]; then
            echo "[ERROR] App '$app_name' version '$provided_app_version' not found using the following:"
            echo -e "\t- $URL1"
            echo -e "\t- $URL2"
            echo -e "\t- $URL3"
            exit 1
        fi
        curl -sL "$RELEASE_ARCHIVE_URL" | tar -xz -C "$APP_DIR" --strip-components=1
    fi

    cd "$WORKING_DIR"
    # enable the app
    run_occ app:enable -f "$app_name"
done
IFS=$OLD_IFS

# upgrade Nextcloud apps
run_occ upgrade
run_occ maintenance:mode --off

###################################
# Setup apps                      #
###################################
run_occ security:certificates:import /etc/ssl/certs/ca-certificates.crt
if [[ -n "$SSL_CERT_FILE" && -f "$SSL_CERT_FILE" ]]; then
    run_occ security:certificates:import "$SSL_CERT_FILE"
else
    echo "[INFO] Skipping custom CA import because SSL_CERT_FILE is not set to an existing file"
fi
# Lab-only: OP/Keycloak resolve to in-cluster/private IPs in k3d and PullPreview.
run_occ config:system:set allow_local_remote_servers --value 1
# Keycloak must be reachable before configuring the OIDC provider. In preview,
# OIDC_KEYCLOAK_WAIT_URL points at the in-cluster Keycloak service so the wait and
# the provider registration do not depend on public HTTPS (Caddy/ACME), which is
# not reachable over hairpin from inside the pod. The discovery document still
# advertises the public issuer via KEYCLOAK_HOSTNAME, so the stored provider is
# unchanged. Local/dev leaves it unset and keeps using the public URL + CA mount.
OIDC_WAIT_URL="${OIDC_KEYCLOAK_WAIT_URL:-$OIDC_KEYCLOAK_DISCOVERY_URL}"
wait_for_url "$OIDC_WAIT_URL"
# setup user_oidc app (store_login_token: documented requirement for OIDC storage auth)
run_occ config:app:set --value=1 user_oidc store_login_token
run_occ config:system:set user_oidc --type boolean --value="true" oidc_provider_bearer_validation
run_occ user_oidc:provider "$OIDC_KEYCLOAK_PROVIDER_NAME" \
    -c "$OIDC_KEYCLOAK_NEXTCLOUD_CLIENT_ID" \
    -s "$OIDC_KEYCLOAK_NEXTCLOUD_CLIENT_SECRET" \
    -d "$OIDC_KEYCLOAK_DISCOVERY_URL" \
    -o "openid profile email api_v3"
run_occ user_oidc:provider "$OIDC_KEYCLOAK_PROVIDER_NAME" --check-bearer 1

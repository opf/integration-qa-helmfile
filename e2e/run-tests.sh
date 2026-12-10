#!/usr/bin/env bash
# Run Playwright E2E tests in Docker (browsers + Node deps stay in the image).
# Usage: ./run-tests.sh [--build] [--no-open-report] [playwright args...]
# E2E_ENV=local|pullpreview|edge|stage (default: local).
# Local Helm: default hosts via extra_hosts (*.test → host-gateway).
# PullPreview: export E2E_ENV=pullpreview OPENPROJECT_HOST=... (and NC/KC hosts) from the deploy.
# After package-lock / Dockerfile changes: ./run-tests.sh --build
# Agents: prefer --no-open-report so the run does not open a browser on the host.

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PW_VERSION="$("${SCRIPT_DIR}/scripts/playwright-version.sh")"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-v${PW_VERSION}}"
export PLAYWRIGHT_VERSION

echo "E2E_ENV=${E2E_ENV:-local} | image=${PLAYWRIGHT_VERSION} | platform=$(uname -s)/$(uname -m)"

PLAYWRIGHT_ARGS=()
BUILD_FLAG=""
OPEN_REPORT=1
for arg in "$@"; do
  case "$arg" in
    --build) BUILD_FLAG="--build" ;;
    --no-open-report) OPEN_REPORT="" ;;
    *) PLAYWRIGHT_ARGS+=("$arg") ;;
  esac
done

# Local: chart generates a per-cluster MCP token; Secret wins over a stale shell export.
if [ "${E2E_ENV:-local}" = "local" ] && command -v kubectl >/dev/null 2>&1; then
  from_secret="$(kubectl get secret opnc-secrets -n opnc-integration -o jsonpath='{.data.mcp-oauth-token}' 2>/dev/null | base64 --decode || true)"
  if [ -n "$from_secret" ]; then
    MCP_OAUTH_TOKEN="$from_secret"
    export MCP_OAUTH_TOKEN
  fi
fi
if [ "${E2E_ENV:-local}" = "local" ] && [ -z "${MCP_OAUTH_TOKEN:-}" ]; then
  echo "Missing MCP_OAUTH_TOKEN for local. Deploy the stack, or: kubectl get secret opnc-secrets -n opnc-integration -o jsonpath='{.data.mcp-oauth-token}' | base64 --decode" >&2
  exit 1
fi

mkdir -p test-results playwright-report

EXTRA_MOUNTS=()
ca_cert_path=""
if [ -f opnc-root-ca.crt ]; then
  ca_cert_path="$(pwd)/opnc-root-ca.crt"
elif [ -f ../opnc-root-ca.crt ]; then
  ca_cert_path="$(cd .. && pwd)/opnc-root-ca.crt"
fi

if [ -n "${ca_cert_path}" ]; then
  EXTRA_MOUNTS+=(--volume "${ca_cert_path}:/app/opnc-root-ca.crt:ro")
  export NODE_EXTRA_CA_CERTS=/app/opnc-root-ca.crt
fi

# Mount host kubeconfig so TC-2258 can kubectl→rails inside Docker (local k3d).
# Rewrite loopback API server to host-gateway; clean up the temp copy after the run.
# k3d cert SANs include localhost but not host.docker.internal — set tls-server-name.
kube_mount_tmp=""
if [ "${E2E_ENV:-local}" = "local" ]; then
  host_kube="${KUBECONFIG:-${HOME}/.kube/config}"
  if [ -f "${host_kube}" ]; then
    kube_mount_tmp="$(mktemp)"
    # shellcheck disable=SC2016
    sed -E \
      -e 's#https://127\.0\.0\.1:#https://host.docker.internal:#g' \
      -e 's#https://0\.0\.0\.0:#https://host.docker.internal:#g' \
      -e 's#https://localhost:#https://host.docker.internal:#g' \
      "${host_kube}" >"${kube_mount_tmp}"
    if command -v kubectl >/dev/null 2>&1; then
      while IFS= read -r cluster_name; do
        [ -n "${cluster_name}" ] || continue
        server="$(kubectl --kubeconfig "${kube_mount_tmp}" config view --raw \
          -o "jsonpath={.clusters[?(@.name==\"${cluster_name}\")].cluster.server}" 2>/dev/null || true)"
        case "${server}" in
          *host.docker.internal*)
            kubectl --kubeconfig "${kube_mount_tmp}" config set-cluster "${cluster_name}" \
              --tls-server-name=localhost >/dev/null
            ;;
        esac
      done < <(kubectl --kubeconfig "${kube_mount_tmp}" config get-clusters 2>/dev/null | tail -n +2)
    fi
    EXTRA_MOUNTS+=(--volume "${kube_mount_tmp}:/tmp/kube/config:ro")
    export KUBECONFIG=/tmp/kube/config
  fi
fi

run_cmd=(docker compose run --rm $BUILD_FLAG e2e)
if [ ${#EXTRA_MOUNTS[@]} -gt 0 ]; then
  run_cmd=(docker compose run --rm "${EXTRA_MOUNTS[@]}" $BUILD_FLAG e2e)
fi
[ ${#PLAYWRIGHT_ARGS[@]} -gt 0 ] && run_cmd+=("${PLAYWRIGHT_ARGS[@]}")
set +e
"${run_cmd[@]}"
exitcode=$?
set -e
if [ -n "${kube_mount_tmp}" ]; then
  rm -f "${kube_mount_tmp}"
fi
if [ -n "${OPEN_REPORT:-}" ]; then
  latest_report="$(ls -td playwright-report/run-*/report/index.html 2>/dev/null | head -1)"
  if [ -n "$latest_report" ]; then
    echo "Opening report: $latest_report"
    if [ "$(uname -s)" = "Darwin" ]; then
      open "$latest_report"
    elif command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$latest_report"
    else
      echo "Report saved at $latest_report"
    fi
  fi
fi
exit $exitcode

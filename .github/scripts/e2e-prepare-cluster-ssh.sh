#!/usr/bin/env bash
# Ephemeral Hetzner CA-signed SSH credentials for Playwright → preview kubectl exec.
# Requires HETZNER_CA_KEY in the environment (same secret PullPreview uses).
# Usage: e2e-prepare-cluster-ssh.sh <host> [user] [out_dir]
set -euo pipefail

host="${1:?preview SSH host (IP) required}"
user="${2:-root}"
out_dir="${3:-${RUNNER_TEMP:-/tmp}/e2e-cluster-ssh}"

if [[ -z "${HETZNER_CA_KEY:-}" ]]; then
  echo "::error::HETZNER_CA_KEY is required to mint preview SSH certificates" >&2
  exit 1
fi

mkdir -p "${out_dir}"
chmod 700 "${out_dir}"
umask 077

ca_key="${out_dir}/ca"
user_key="${out_dir}/id_rsa"
printf '%s\n' "${HETZNER_CA_KEY}" >"${ca_key}"
chmod 600 "${ca_key}"

ssh-keygen -t rsa -b 2048 -f "${user_key}" -N "" -q
# ssh-keygen prints "Signed user key …" on stderr even on success
ssh-keygen -s "${ca_key}" -I "e2e-$(date +%s)" -n "${user}" -V "+2h" "${user_key}.pub" >/dev/null 2>&1
cert_file="${user_key}-cert.pub"
if [[ ! -f "${cert_file}" ]]; then
  echo "::error::ssh-keygen did not write ${cert_file}" >&2
  exit 1
fi

# Drop CA material from disk once the user cert is signed.
rm -f "${ca_key}"

if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "E2E_CLUSTER_SSH_HOST=${host}"
    echo "E2E_CLUSTER_SSH_USER=${user}"
    echo "E2E_CLUSTER_SSH_KEY_FILE=${user_key}"
    echo "E2E_CLUSTER_SSH_CERT_FILE=${cert_file}"
  } >>"${GITHUB_ENV}"
fi

echo "Prepared cluster SSH for ${user}@${host}"

#!/usr/bin/env bash
# Assert e2e-prepare-cluster-ssh.sh mints key+cert from a throwaway CA.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

ssh-keygen -t rsa -b 2048 -f "${tmp}/ca" -N "" -q
export HETZNER_CA_KEY
HETZNER_CA_KEY="$(cat "${tmp}/ca")"
unset GITHUB_ENV

out="${tmp}/out"
"${ROOT}/.github/scripts/e2e-prepare-cluster-ssh.sh" "203.0.113.10" "root" "${out}" >/dev/null

[[ -f "${out}/id_rsa" ]] || { echo "missing private key"; exit 1; }
[[ -f "${out}/id_rsa-cert.pub" ]] || { echo "missing cert"; exit 1; }
[[ ! -f "${out}/ca" ]] || { echo "CA key should be removed after signing"; exit 1; }
ssh-keygen -L -f "${out}/id_rsa-cert.pub" | grep -E '^\s+root$' >/dev/null || {
  echo "cert principal mismatch"
  exit 1
}
echo "e2e-prepare-cluster-ssh.test.sh OK"

#!/usr/bin/env bash
# Build a GitHub Actions matrix include JSON for Playwright PullPreview shards.
# Usage: resolve-e2e-shards.sh <shard_count> [suite]
# MCP is forced to a single shard (no multi-preview MCP sharding).
#
# Raise shard_count only when one preview + E2E_WORKERS=2 is still too slow.
# Product suites (XWiki / GitLab) stay separate workflow jobs (like SSO ∥ OAuth2),
# not Playwright shards — each shard is a full Hetzner PullPreview.
set -euo pipefail

if [[ "${1:-}" == "--self-check" ]]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  one="$("${script_dir}/resolve-e2e-shards.sh" 1 all)"
  two="$("${script_dir}/resolve-e2e-shards.sh" 2 integration)"
  mcp="$("${script_dir}/resolve-e2e-shards.sh" 2 mcp)"
  [[ "${one}" == '[{"shard":1,"shard_total":1}]' ]] || {
    echo "self-check failed: count=1 => ${one}" >&2
    exit 1
  }
  [[ "${two}" == '[{"shard":1,"shard_total":2},{"shard":2,"shard_total":2}]' ]] || {
    echo "self-check failed: count=2 => ${two}" >&2
    exit 1
  }
  [[ "${mcp}" == '[{"shard":1,"shard_total":1}]' ]] || {
    echo "self-check failed: mcp forces 1 => ${mcp}" >&2
    exit 1
  }
  echo "resolve-e2e-shards self-check ok"
  exit 0
fi

count="${1:-1}"
suite="${2:-}"

if [[ "${suite}" == "mcp" ]]; then
  count=1
fi

if ! [[ "${count}" =~ ^[12]$ ]]; then
  echo "::error::shard_count must be 1 or 2 (got: ${count})" >&2
  exit 1
fi

items=()
for ((shard = 1; shard <= count; shard++)); do
  items+=("{\"shard\":${shard},\"shard_total\":${count}}")
done

joined="$(IFS=,; echo "${items[*]}")"
printf '[%s]\n' "${joined}"

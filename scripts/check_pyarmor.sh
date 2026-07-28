#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname -- "$SCRIPT_DIR")"
PYTHON_VERSION="${PYTHON_VERSION:-3.12}"

cd "$REPO_ROOT"

if (( $# > 1 )) || { (( $# == 1 )) && [[ "$1" != "--staged" ]]; }; then
  echo "Usage: scripts/check_pyarmor.sh [--staged]" >&2
  exit 64
fi

if [[ "${1:-}" == "--staged" ]]; then
  should_run=0
  while IFS= read -r file; do
    case "$file" in
      scripts/check_pyarmor.sh|.githooks/pre-commit)
        should_run=1
        break
        ;;
      core/src/*.py|host/src/*.py)
        case "$file" in
          */langchain_runner.py|*/legacy_mcp_adapter.py|*/tests/*|*/test_*.py|*/solutions/builtin/*/skills/*|*/tokenize/data/*)
            continue
            ;;
        esac
        should_run=1
        break
        ;;
    esac
  done < <(git diff --cached --name-only --diff-filter=ACMRD)

  if (( should_run == 0 )); then
    exit 0
  fi

  echo "[pre-commit] Checking PyArmor encryption..."
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

uv tool run --python "$PYTHON_VERSION" --from pyarmor-cli pyarmor gen -r \
  --exclude '**/langchain_runner.py' \
  --exclude '**/legacy_mcp_adapter.py' \
  --exclude '**/tests/**' \
  --exclude '**/test_*.py' \
  --exclude '**/solutions/builtin/*/skills/**' \
  --exclude '**/tokenize/data/**' \
  -O "$tmp_dir/dist" \
  core/src/blade_agent/core \
  host/src/blade_agent/host

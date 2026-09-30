#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname -- "$SCRIPT_DIR")"
PYTHON_VERSION="${PYTHON_VERSION:-3.12}"
CYTHON_VERSION="${CYTHON_VERSION:-3.2.9}"
SETUPTOOLS_VERSION="${SETUPTOOLS_VERSION:-80.9.0}"

cd "$REPO_ROOT"

if (( $# > 1 )) || {
  (( $# == 1 )) && [[ "$1" != "--staged" ]] && [[ "$1" != "--smoke" ]]
}; then
  echo "Usage: scripts/check_native_extensions.sh [--staged|--smoke]" >&2
  exit 64
fi

run_builder() {
  uv tool run \
    --python "$PYTHON_VERSION" \
    --from "cython==$CYTHON_VERSION" \
    --with "setuptools==$SETUPTOOLS_VERSION" \
    python scripts/build_native_extensions.py "$@"
}

case "${1:-}" in
  --staged)
    echo "[pre-commit] Checking native extension compilation..."
    run_builder --check --staged
    ;;
  --smoke)
    smoke_root="$(mktemp -d)"
    trap 'rm -rf "$smoke_root"' EXIT
    for component in core host server; do
      mkdir -p "$smoke_root/$component"
      cp -a "$component/src" "$smoke_root/$component/src"
    done

    run_builder --project-root "$smoke_root"

    export BLADE_TEST_SOURCE_ROOT="$smoke_root"
    export PYTHONPATH="$smoke_root/core/src:$smoke_root/host/src:$smoke_root/server/src"
    .venv/bin/python - <<'PY'
from pathlib import Path

import blade_agent.core.runtime.tool_arguments as core_arguments
import blade_agent.host.execution.local as host_local
import blade_agent.server.app as server_app
import blade_agent.services.license_client as license_client

modules = (core_arguments, host_local, server_app, license_client)
for module in modules:
    module_path = Path(module.__file__)
    if module_path.suffix != ".so":
        raise RuntimeError(f"{module.__name__} was not loaded from .so: {module_path}")

runner = Path(host_local.__file__).with_name("langchain_runner.py")
adapter = runner.parents[1] / "skills" / "legacy_mcp_adapter.py"
if not runner.is_file() or not adapter.is_file():
    raise RuntimeError("runtime source resources required by sandbox adapters are missing")
PY
    .venv/bin/python -m pytest -q \
      tests/test_langchain_runner.py \
      tests/test_legacy_skill_mcp_adapter.py \
      tests/test_tokenizer_client.py \
      tests/test_license_client.py \
      tests/test_solution_graph.py \
      tests/test_server_health.py::test_health_endpoint_returns_ok \
      tests/test_host_execution.py::test_run_skill_tool_docker_mode
    ;;
  *)
    run_builder --check
    ;;
esac

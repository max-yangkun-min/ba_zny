#!/usr/bin/env bash
# Runner-side precompile only; registry cache transport belongs to each workflow.
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
compiled=false
trap 'printf "compiled=%s\n" "${compiled}" >> "${GITHUB_OUTPUT}"' EXIT
cd "${1:?checked-out source path is required}"

# Old source may lack the script or its external build-dir option. Its own
# Dockerfile must keep compiling instead of receiving a newer build script.
if ! python3 scripts/build_native_extensions.py --help 2>/dev/null \
    | grep -q -- '--build-dir'; then
  echo "::notice::checked-out source lacks --build-dir; skipping runner precompile (Docker fallback compiles)."
  exit 0
fi

: "${BUILD_PYTHON:?BUILD_PYTHON is required}"
: "${CCACHE_DIR:?CCACHE_DIR is required}"
: "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
mkdir -p "${CCACHE_DIR}"
# Keep roughly a dozen generations without growing cache transfers indefinitely.
ccache -M 500M
ccache -z
uv tool run --python "${BUILD_PYTHON}" \
  --from cython==3.2.9 --with setuptools==80.9.0 \
  python scripts/build_native_extensions.py \
    --build-dir "${GITHUB_WORKSPACE}/.native-build-cache"
# Verbose stats distinguish direct and preprocessed hits after Cython regeneration.
ccache -s -v
compiled=true

#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGES_DIR="$REPO_ROOT/docker/sandbox-images"

build_one() {
    local dir_name="$1"
    local dir="$IMAGES_DIR/$dir_name"
    local tag="${SANDBOX_IMAGE:-blade-sandbox:$dir_name}"

    if [ ! -f "$dir/Dockerfile" ]; then
        echo "ERROR: $dir/Dockerfile not found" >&2
        return 1
    fi

    echo "==> Building $tag"
    # context 用仓库根，让 Dockerfile 能读取 docker/sandbox-images 下的依赖清单。
    docker build -t "$tag" -f "$dir/Dockerfile" "$REPO_ROOT"
    echo "    Done: $tag"
}

if [ $# -gt 0 ]; then
    for dir_name in "$@"; do
        build_one "$dir_name"
    done
else
    build_one "default"
    for dir in "$IMAGES_DIR"/*/; do
        dir_name="$(basename "$dir")"
        [ "$dir_name" = "default" ] && continue
        [ -f "$dir/Dockerfile" ] || continue
        build_one "$dir_name"
    done
fi

echo ""
echo "可用沙盒镜像:"
docker images --format "  {{.Repository}}:{{.Tag}}  {{.Size}}" | rg "blade-sandbox|registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox" || true

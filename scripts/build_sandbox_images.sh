#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IMAGES_DIR="$SCRIPT_DIR/../docker/sandbox-images"
IMAGE_PREFIX="${IMAGE_PREFIX:-blade-sandbox}"

build_one() {
    local sandbox_type="$1"
    local dir="$IMAGES_DIR/$sandbox_type"

    if [ ! -f "$dir/Dockerfile" ]; then
        echo "ERROR: $dir/Dockerfile not found" >&2
        return 1
    fi

    echo "==> Building $IMAGE_PREFIX:$sandbox_type"
    docker build -t "$IMAGE_PREFIX:$sandbox_type" "$dir"
    echo "    Done: $IMAGE_PREFIX:$sandbox_type"
}

if [ $# -gt 0 ]; then
    for sandbox_type in "$@"; do
        build_one "$sandbox_type"
    done
else
    build_one "default"
    for dir in "$IMAGES_DIR"/*/; do
        sandbox_type="$(basename "$dir")"
        [ "$sandbox_type" = "default" ] && continue
        [ -f "$dir/Dockerfile" ] || continue
        build_one "$sandbox_type"
    done
fi

echo ""
echo "可用沙盒镜像:"
docker images --filter "reference=$IMAGE_PREFIX:*" --format "  {{.Repository}}:{{.Tag}}  {{.Size}}"

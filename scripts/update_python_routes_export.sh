#!/usr/bin/env bash
# 重新生成 Go 侧嵌入的 Python 路由清单。
#
# `/openapi.json` 由 Go 在请求时生成（#4443）：Go 应答的路径来自它自己的路由表，
# Python 仍应答的路径与 FastAPI 的请求/响应模型来自这份导出。导出在构建期完成
# 并 `go:embed` 进二进制，所以网关不需要在启动时依赖某个 Python 副本在线。
#
# Python 路由变更时必须重跑本脚本，否则文档会描述一份已经过时的 API 面——不会
# 报错，只会安静地少几条或错几条。`scripts/check_python_routes_export.sh` 在 CI
# 里做这个校验。
#
# 用法（仓库根）：
#   scripts/update_python_routes_export.sh           # 写入
#   scripts/update_python_routes_export.sh --check   # 只校验是否最新
set -Eeuo pipefail

readonly target="ba/internal/server/python_routes.json"
readonly repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

check_only=false
if (($# > 0)); then
    if [[ "$1" == "--check" ]]; then
        check_only=true
    else
        echo "usage: $0 [--check]" >&2
        exit 64
    fi
fi

readonly generated="$(mktemp)"
trap 'rm -f "$generated"' EXIT

PYTHONPATH="core/src:host/src:server/src" \
    uv run python scripts/export_python_routes.py >"$generated"

if $check_only; then
    if ! diff -q "$generated" "$target" >/dev/null; then
        echo "python route export is stale: run scripts/update_python_routes_export.sh" >&2
        diff -u "$target" "$generated" | head -40 >&2 || true
        exit 1
    fi
    echo "python route export is up to date"
    exit 0
fi

cp "$generated" "$target"
echo "wrote $target"

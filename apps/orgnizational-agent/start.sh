#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# 可选本地配置：复制 .env.example 为 .env.local 后修改。
if [[ -f .env.local ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env.local
  set +a
fi

MODE="${1:-${OA_MODE:-preview}}"
case "$MODE" in
  preview)
    export OA_BA_URL="${OA_BA_URL:-https://agent.preview.bladeai.com.cn}"
    export OA_PUBLIC_URL="${OA_PUBLIC_URL:-http://localhost:${OA_PORT:-3102}}"
    export OA_PA_URL="${OA_PA_URL:-https://pa.preview.bladeai.com.cn}"
    # 不覆盖 OA_DATA_DIR：默认落在 <app>/data，备份落 <app>/.data-backups。
    # 放在 /tmp 会被系统的 tmp_cleaner 清掉（超过 3 天），且备份就在数据目录旁边，一起没。
    ;;
  local)
    export OA_BA_URL="${OA_BA_URL:-http://agent.ba.test}"
    export OA_PUBLIC_URL="${OA_PUBLIC_URL:-http://localhost:${OA_PORT:-3102}}"
    ;;
  *)
    echo "用法: ./start.sh [preview|local]" >&2
    echo "  preview  连 https://agent.preview.bladeai.com.cn（默认）" >&2
    echo "  local    连本地 http://agent.ba.test" >&2
    exit 1
    ;;
esac

echo "[start.sh] 模式: $MODE"
echo "[start.sh] BA: $OA_BA_URL"
echo "[start.sh] 页面: $OA_PUBLIC_URL"
echo "[start.sh] 数据: ${OA_DATA_DIR:-$PWD/data}"
exec pnpm start

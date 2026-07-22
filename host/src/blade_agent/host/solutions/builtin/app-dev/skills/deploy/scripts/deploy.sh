#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  deploy.sh pick-port
  deploy.sh up      --app-name <名称> [--app-dir <绝对路径>] [--title <展示名>]
  deploy.sh status  --app-name <名称>
  deploy.sh logs    --app-name <名称> [--tail <行数，默认 200>]
  deploy.sh stop    --app-name <名称>
  deploy.sh start   --app-name <名称>
  deploy.sh retry   --app-name <名称>
  deploy.sh down    --app-name <名称>

作用：
  回调 blade-agent server 的 /api/deploy-to-os 系列接口，把当前项目已经生成好的
  deploy/docker-compose.yaml + deploy/meta.yaml 交给 blade-os 部署与管理。
  鉴权复用沙盒里现成的 $BLADE_API_URL / $BLADE_API_TOKEN（跟 blade 命令行同一套），
  这个脚本、这个沙盒都不会接触 blade-os 的 service token——那个 token 只在
  blade-agent server 端持有。

  --app-name 是这次部署的身份标识：同一个 --app-name 重新执行 up 视为「重新部署」，
  不同 --app-name 视为独立的新应用（可以在同一个会话里部署多个应用）。
  --app-dir 缺省时使用当前工作目录所在的项目根（依赖 blade 提供的 $PWD 上下文）。
EOF
}

if [ "$#" -lt 1 ]; then
  usage >&2
  exit 2
fi

: "${BLADE_API_URL:?BLADE_API_URL 未设置；请在 Blade Agent 会话沙盒内运行}"
: "${BLADE_API_TOKEN:?BLADE_API_TOKEN 未设置；请在 Blade Agent 会话沙盒内运行}"
: "${BLADE_SESSION_ID:?BLADE_SESSION_ID 未设置；请在 Blade Agent 会话沙盒内运行}"

action="$1"
shift
app_name=""
app_dir=""
title=""
tail_lines="200"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --app-name)
      app_name="${2:-}"
      shift 2
      ;;
    --app-dir)
      app_dir="${2:-}"
      shift 2
      ;;
    --title)
      title="${2:-}"
      shift 2
      ;;
    --tail)
      tail_lines="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$app_name" ] && [ "$action" != "pick-port" ]; then
  echo "缺少 --app-name" >&2
  usage >&2
  exit 2
fi

auth_header="Authorization: Bearer ${BLADE_API_TOKEN}"
base="${BLADE_API_URL%/}/api/deploy-to-os"

# 用 python 拼 JSON，避免手写转义在应用名/标题带引号或中文时出错。
json_body() {
  BLADE_APP_NAME="$app_name" BLADE_APP_DIR="$app_dir" BLADE_TITLE="$title" \
    BLADE_SESSION_ID="$BLADE_SESSION_ID" python3 - <<'PY'
import json
import os

body = {
    "session_id": os.environ["BLADE_SESSION_ID"],
    "app_name": os.environ["BLADE_APP_NAME"],
}
if os.environ.get("BLADE_APP_DIR"):
    body["app_dir"] = os.environ["BLADE_APP_DIR"]
if os.environ.get("BLADE_TITLE"):
    body["title"] = os.environ["BLADE_TITLE"]
print(json.dumps(body))
PY
}

# 统一请求：不用 curl -f（那个会在 4xx/5xx 时把响应体一起吞掉，只剩一个空白的
# 非零退出码，报错排查不出原因——这个坑已经在真实联调里踩过一次）。这里自己
# 拼状态码到响应体末尾、自己判断，失败时把服务端返回的错误信息原样打出来。
call_api() {
  local method="$1"; shift
  local url="$1"; shift
  local response status body
  response="$(curl -s -w '\n%{http_code}' -X "$method" "$url" -H "$auth_header" "$@")"
  status="${response##*$'\n'}"
  body="${response%$'\n'*}"
  if [ "$status" -ge 400 ] 2>/dev/null; then
    echo "请求失败：HTTP $status" >&2
    echo "$body" >&2
    echo "请求地址：$method $url" >&2
    exit 1
  fi
  echo "$body"
}

case "$action" in
  pick-port)
    # 挑一个当前真的能 bind 的宿主端口(跟老版 blade deploy CLI 同一个 25001-27000
    # 区间、同一份探测逻辑),不用自己瞎猜端口号再撞冲突。返回 {"port": <数字>}。
    call_api GET "$base/allocate-port"
    ;;
  up)
    call_api POST "$base" -H "Content-Type: application/json" -d "$(json_body)"
    ;;
  status)
    call_api GET "$base/$BLADE_SESSION_ID" -G --data-urlencode "app_name=$app_name"
    ;;
  logs)
    call_api GET "$base/$BLADE_SESSION_ID/logs" -G \
      --data-urlencode "app_name=$app_name" --data-urlencode "tail=$tail_lines"
    ;;
  stop|start|retry)
    call_api POST "$base/$BLADE_SESSION_ID/$action" -G --data-urlencode "app_name=$app_name"
    ;;
  down)
    call_api DELETE "$base/$BLADE_SESSION_ID" -G --data-urlencode "app_name=$app_name"
    ;;
  *)
    echo "未知操作：$action" >&2
    usage >&2
    exit 2
    ;;
esac

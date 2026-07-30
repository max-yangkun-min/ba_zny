#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  publish.sh categories
  publish.sh publish    --app-name <名称> --summary <卡片简介> --description <详细介绍>
                        --category <分类> [--tags <逗号分隔标签>] [--name <展示名>]
  publish.sh status     --app-name <名称>
  publish.sh unpublish  --app-name <名称> [--reason <原因>]
  publish.sh screenshot --app-name <名称> --file <本地截图文件路径>

作用：
  回调 blade-agent server 的 /api/market-publish 系列接口，把已经用 deploy skill
  上线成功的应用发布到 Blade OS 应用市场（让其他用户能发现、安装它），或者从市场
  下架。跟 deploy skill 的 up/down 是两回事：这里管的是"上架/下架市场条目"，不影响
  应用本身是否在运行——下架市场条目不会停用应用，已经装了的用户不受影响。鉴权
  复用沙盒里现成的 $BLADE_API_URL/$BLADE_API_TOKEN（跟 deploy skill 同一套），这个
  脚本、这个沙盒都不会接触 blade-os 的 service token。

  --app-name 必须跟 deploy skill 上线时用的 --app-name 完全一致——市场条目挂在
  这次上线对应的服务记录上，传错会报"应用尚未部署"。

  screenshot：给已发布的市场条目传一张截图，--file 是本地文件路径（沙盒里用
  chrome 工具对着 verify_url 现拍的 PNG，不是真人手动挑图，见 SKILL.md 的截图
  步骤）。最多 6 张、单张不超过 5MB，只接受 png/jpeg/webp；必须先 publish 成功
  （有市场条目）才能传，应用还没发布时会报"应用尚未发布到应用市场"。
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
summary=""
description=""
category=""
tags=""
name=""
reason=""
file=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --app-name)
      app_name="${2:-}"
      shift 2
      ;;
    --summary)
      summary="${2:-}"
      shift 2
      ;;
    --description)
      description="${2:-}"
      shift 2
      ;;
    --category)
      category="${2:-}"
      shift 2
      ;;
    --tags)
      tags="${2:-}"
      shift 2
      ;;
    --name)
      name="${2:-}"
      shift 2
      ;;
    --reason)
      reason="${2:-}"
      shift 2
      ;;
    --file)
      file="${2:-}"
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

if [ -z "$app_name" ] && [ "$action" != "categories" ]; then
  echo "缺少 --app-name" >&2
  usage >&2
  exit 2
fi

if [ "$action" = "publish" ] && { [ -z "$summary" ] || [ -z "$description" ] || [ -z "$category" ]; }; then
  echo "publish 需要同时提供 --summary、--description 和 --category" >&2
  usage >&2
  exit 2
fi

if [ "$action" = "screenshot" ]; then
  if [ -z "$file" ]; then
    echo "screenshot 需要提供 --file" >&2
    usage >&2
    exit 2
  fi
  if [ ! -f "$file" ]; then
    echo "截图文件不存在：$file" >&2
    exit 2
  fi
fi

auth_header="Authorization: Bearer ${BLADE_API_TOKEN}"
base="${BLADE_API_URL%/}/api/market-publish"

# 用 python 拼 JSON，避免手写转义在简介/标签带引号或中文时出错。
publish_body() {
  BLADE_SESSION_ID="$BLADE_SESSION_ID" BLADE_APP_NAME="$app_name" BLADE_SUMMARY="$summary" \
    BLADE_DESCRIPTION="$description" BLADE_CATEGORY="$category" BLADE_TAGS="$tags" \
    BLADE_NAME="$name" python3 - <<'PY'
import json
import os

body = {
    "session_id": os.environ["BLADE_SESSION_ID"],
    "app_name": os.environ["BLADE_APP_NAME"],
    "summary": os.environ["BLADE_SUMMARY"],
    "description": os.environ["BLADE_DESCRIPTION"],
    "category": os.environ["BLADE_CATEGORY"],
}
tags_raw = os.environ.get("BLADE_TAGS", "")
if tags_raw.strip():
    body["tags"] = [t.strip() for t in tags_raw.split(",") if t.strip()]
if os.environ.get("BLADE_NAME"):
    body["name"] = os.environ["BLADE_NAME"]
print(json.dumps(body))
PY
}

# screenshot 的 app_name 得手动拼进 URL query string（不能用 curl -G
# --data-urlencode——那个选项跟 -F/--form 互斥，curl 会直接报"You can only
# select one HTTP request method"、请求根本发不出去，这个坑之前在 deploy.sh 的
# change-icon 上踩过一次，这次在 screenshot 的 multipart 上传上又踩了一次）。
urlencode() {
  python3 -c "import urllib.parse, sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$1"
}

# 统一请求：不用 curl -f（那个会在 4xx/5xx 时把响应体一起吞掉，只剩一个空白的
# 非零退出码，报错排查不出原因——这个坑已经在 deploy.sh 的联调里踩过一次）。这里
# 自己拼状态码到响应体末尾、自己判断，失败时把服务端返回的错误信息原样打出来。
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
  categories)
    # 返回 {"categories": [...]}——发布前先拿这个,不要凭记忆编一个分类名。
    call_api GET "$base/categories"
    ;;
  publish)
    call_api POST "$base" -H "Content-Type: application/json" -d "$(publish_body)"
    ;;
  status)
    call_api GET "$base/$BLADE_SESSION_ID" -G --data-urlencode "app_name=$app_name"
    ;;
  unpublish)
    if [ -n "$reason" ]; then
      call_api DELETE "$base/$BLADE_SESSION_ID" -G \
        --data-urlencode "app_name=$app_name" --data-urlencode "reason=$reason"
    else
      call_api DELETE "$base/$BLADE_SESSION_ID" -G --data-urlencode "app_name=$app_name"
    fi
    ;;
  screenshot)
    call_api POST "$base/$BLADE_SESSION_ID/screenshots?app_name=$(urlencode "$app_name")" \
      -F "file=@${file}"
    ;;
  *)
    echo "未知操作：$action" >&2
    usage >&2
    exit 2
    ;;
esac

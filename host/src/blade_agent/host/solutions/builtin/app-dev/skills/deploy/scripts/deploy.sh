#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  deploy.sh pick-port
  deploy.sh sandbox-image
  deploy.sh search-icons [--category <分类>]
  deploy.sh up          [--app-dir <绝对路径>] [--title <展示名>]
                        [--url-name <英文短名>]
                        [--icon-name <图标名> --icon-background <背景色>]
                        [--wait] [--wait-timeout <秒数，默认 180>]
  deploy.sh status
  deploy.sh verify
  deploy.sh logs        [--tail <行数，默认 200>]
  deploy.sh stop
  deploy.sh start
  deploy.sh retry
  deploy.sh down
  deploy.sh change-icon --icon-name <图标名> --icon-background <背景色>

作用：
  回调 blade-agent server 的 /api/deploy-to-os 系列接口，把当前项目已经生成好的
  deploy/docker-compose.yaml + deploy/meta.yaml 交给 blade-os 部署与管理。
  鉴权复用沙盒里现成的 $BLADE_API_URL / $BLADE_API_TOKEN（跟 blade 命令行同一套），
  这个脚本、这个沙盒都不会接触 blade-os 的 service token——那个 token 只在
  blade-agent server 端持有。

  应用身份跟着当前软件工厂项目走，没有 --app-name 这个参数（不是可选，是
  压根不存在）：同一个项目重新执行 up 永远视为「重新部署」（保留访问地址
  和数据）——一个项目只对应一个应用，想部署新的独立应用要开新的项目/会话，
  不是在同一个会话里换个名字。所有子命令都按当前项目自己识别，不需要额外
  传身份参数。展示名字（Blade OS 服务管理页面
  看到的名字）默认就是当前项目自己的名字，不需要现场想一个名字，也不会跟
  用户自己给项目起的名字对不上；只有用户明确要求"这次上线用一个不一样的
  展示名字"时才传 --title，用户要求的是重命名项目本身则走 project-management
  的重命名，不要传 --title（下次 up 会自动带出新项目名）。
  --url-name 只影响对外访问域名里的英文短名：传 terminal 时，域名形如
  terminal-xxxxxxxx.app.example；不传时直接使用短码，形如
  xxxxxxxx.app.example。它不影响中文展示名。
  --app-dir 缺省时使用当前工作目录所在的项目根（脚本自己取 $PWD 传给服务端，
  不是服务端自己猜——服务端收不到 app_dir 时退回的是整个会话 workspace 根目录，
  项目不在 workspace 根、而是某个子目录时两者对不上，会报"找不到
  deploy/docker-compose.yaml"，实测复现过）。

  search-icons [--category <分类>]：从 blade-os 受控图标库里浏览图标，按
  category 返回该分类下全部图标（带 name/category/tags），不传 category 就是
  全量。不做任何语义打分/关键词匹配——从返回的候选里凭自己对图标 tags 的理解
  挑一个语义最贴切的 name，传给 --icon-name。分类取值见 SKILL.md「图标」一节。
  不再像之前那样把整份图标目录硬编码进 SKILL.md 提示词，改成实时查询，不存在
  "目录过期"这个问题。

  --wait：up 受理成功（HTTP 2xx）之后，脚本自己轮询 status 直到变成 running
  再返回，不用你自己再手动查好几次 status——容器创建是异步的，up 返回成功
  只代表"开始处理"，不代表已经 running。等到 --wait-timeout（默认 180 秒）还
  没变成 running，会把最后一次查到的状态原样打出来，不当成失败处理，异步
  收尾本来就可能比这个更久，超时不是失败信号，别因为这个 retry/down+up。

  --icon-name/--icon-background（up 时可选；change-icon 时必填）：search-icons
  查到的候选图标名 + 一个背景色（纯装饰，随便挑一个协调的即可）。up 时都不传
  就是不指定，blade-os 会按应用名自动生成一个兜底图标（不是报错，只是不一定
  精确贴题）；同一个项目之后重新 up 如果不再传，会沿用上一次已经生效的图标，
  不会被静默打回自动生成。

  想换图标不需要重新 up（那样等于为了换个图标白白重新构建一次容器）——用
  change-icon 单独换，不影响服务运行状态，立即生效，桌面和应用市场同步更新。

  verify：想在当前沙盒里确认一下部署的应用真的能连通，用这个，不要自己拿
  status/up 返回里的 service_url 手动 curl——那个地址是给宿主机浏览器用的，
  在沙盒自己的网络命名空间里 127.0.0.1 指的是沙盒自己，必然连不通，跟部署
  是否成功无关（实测踩过：因为这个原样"验证失败"过一次，其实部署完全正常）。
  这个子命令内部会自动换算成沙盒能连到的地址（host.docker.internal）再去
  连，返回 {"reachable": true/false, "http_status": <状态码或 null>, "url": "..."}。
  即便这里返回 reachable=false，也不代表部署失败——`status` 是 `running` 就是
  成功（blade-os 自己做过真实健康检查），verify 只是给你想额外确认时用的，
  不是部署成功与否的判断依据，失败了也不要因此 retry/重新部署。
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
app_dir="$PWD"
title=""
tail_lines="200"
icon_name=""
icon_background=""
category=""
url_name=""
wait_for_running="false"
wait_timeout="180"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --app-dir)
      app_dir="${2:-}"
      shift 2
      ;;
    --title)
      title="${2:-}"
      shift 2
      ;;
    --url-name)
      url_name="${2:-}"
      shift 2
      ;;
    --tail)
      tail_lines="${2:-}"
      shift 2
      ;;
    --icon-name)
      icon_name="${2:-}"
      shift 2
      ;;
    --icon-background)
      icon_background="${2:-}"
      shift 2
      ;;
    --category)
      category="${2:-}"
      shift 2
      ;;
    --wait)
      wait_for_running="true"
      shift
      ;;
    --wait-timeout)
      wait_timeout="${2:-}"
      if ! [[ "$wait_timeout" =~ ^[0-9]+$ ]]; then
        # 不能收非整数：wait_until_running 里 [ "$elapsed" -ge "$wait_timeout" ]
        # 是 if 条件，传了非整数（比如 "1.5"）这里会报"整数表达式"错误，但因为
        # 处在 if 条件里 set -e 不会终止脚本，结果是超时判断整个失效、轮询没有
        # 上限——所以在这里提前拒绝，而不是让它在轮询循环里悄悄失效。
        echo "--wait-timeout 必须是非负整数（秒），收到：$wait_timeout" >&2
        usage >&2
        exit 2
      fi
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

if [ "$action" = "change-icon" ] && { [ -z "$icon_name" ] || [ -z "$icon_background" ]; }; then
  echo "change-icon 需要同时提供 --icon-name 和 --icon-background" >&2
  usage >&2
  exit 2
fi

auth_header="Authorization: Bearer ${BLADE_API_TOKEN}"
base="${BLADE_API_URL%/}/api/deploy-to-os"

# 用 python 拼 JSON，避免手写转义在应用名/标题带引号或中文时出错。
json_body() {
  BLADE_APP_DIR="$app_dir" BLADE_TITLE="$title" \
    BLADE_ICON_NAME="$icon_name" BLADE_ICON_BACKGROUND="$icon_background" \
    BLADE_URL_NAME="$url_name" \
    BLADE_SESSION_ID="$BLADE_SESSION_ID" python3 - <<'PY'
import json
import os

body = {
    "session_id": os.environ["BLADE_SESSION_ID"],
}
if os.environ.get("BLADE_APP_DIR"):
    body["app_dir"] = os.environ["BLADE_APP_DIR"]
if os.environ.get("BLADE_TITLE"):
    body["title"] = os.environ["BLADE_TITLE"]
if os.environ.get("BLADE_URL_NAME"):
    body["url_name"] = os.environ["BLADE_URL_NAME"]
if os.environ.get("BLADE_ICON_NAME"):
    body["icon_name"] = os.environ["BLADE_ICON_NAME"]
if os.environ.get("BLADE_ICON_BACKGROUND"):
    body["icon_background"] = os.environ["BLADE_ICON_BACKGROUND"]
print(json.dumps(body))
PY
}

# change-icon 专用请求体——只有这两个字段，且都是必填（外层已经校验过）。
icon_body() {
  BLADE_ICON_NAME="$icon_name" BLADE_ICON_BACKGROUND="$icon_background" python3 - <<'PY'
import json
import os

print(json.dumps({
    "icon_name": os.environ["BLADE_ICON_NAME"],
    "icon_background": os.environ["BLADE_ICON_BACKGROUND"],
}))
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

# `up --wait` 用：把"怎么等 status 变 running"这个循环挪到脚本自己做，不用让
# LLM 在 prompt 里反复调用 status 自己判断——up 已经成功受理（HTTP 2xx），这里
# 纯粹是等 Blade OS 后台异步把容器建起来，不是在重新判断部署有没有失败。等到
# 超时还没到 running 就如实把最后一次查到的响应打出来，不当成失败处理（异步
# 收尾本来就可能比 wait_timeout 长，超时不代表部署失败，见 SKILL.md「回执用户」
# 一节——不要因为这个 retry/down+up）。
# GET /{session_id}（status 轮询用的那个端点）不返回 archive_path——这个字段只在
# POST 创建部署那次的响应里有（服务端没有持久化它，见 app_publish.py 的
# BladeOsDeployResult / get_blade_os_deploy），--wait 最终打印的是轮询里最后一次
# GET 的结果，直接用会丢掉这个字段，跟 SKILL.md「回执用户」承诺的返回内容对不上。
# 这里把触发部署那次响应里的 archive_path 补回最终要打印的 JSON。
merge_archive_path() {
  local status_json="$1"
  UP_RESPONSE="$up_response" STATUS_JSON="$status_json" python3 -c "
import json, os
up = json.loads(os.environ['UP_RESPONSE'])
status = json.loads(os.environ['STATUS_JSON'])
archive_path = up.get('archive_path')
if archive_path is not None and 'archive_path' not in status:
    status['archive_path'] = archive_path
print(json.dumps(status))
"
}

wait_until_running() {
  local elapsed interval status_json cur_status
  elapsed=0
  interval=3
  while true; do
    status_json="$(call_api GET "$base/$BLADE_SESSION_ID")"
    cur_status="$(echo "$status_json" | python3 -c "import json,sys; print(json.load(sys.stdin).get('status') or '')" 2>/dev/null)"
    if [ "$cur_status" = "running" ]; then
      merge_archive_path "$status_json"
      return 0
    fi
    if [ "$cur_status" = "error" ]; then
      echo "部署到 error（终态，不是还在异步收尾）——不要继续等，用 deploy.sh logs 看真实报错原因" >&2
      merge_archive_path "$status_json"
      return 1
    fi
    if [ "$elapsed" -ge "$wait_timeout" ]; then
      echo "等待 ${wait_timeout}s 后仍不是 running（当前: ${cur_status:-未知}），不代表部署失败，异步收尾可能还没走完——把下面这份最新状态原样回执给用户，不要自己 retry/down+up" >&2
      merge_archive_path "$status_json"
      return 0
    fi
    sleep "$interval"
    elapsed=$((elapsed + interval))
  done
}

case "$action" in
  pick-port)
    # 挑一个当前真的能 bind 的宿主端口(跟老版 blade deploy CLI 同一个 25001-27000
    # 区间、同一份探测逻辑),不用自己瞎猜端口号再撞冲突。返回 {"port": <数字>}。
    call_api GET "$base/allocate-port"
    ;;
  sandbox-image)
    # 返回当前配置的沙盒镜像标签,Dockerfile 里直接 FROM 它——这个镜像本来就是
    # 跑会话沙盒用的,这台机器上必然已经缓存过,不用另外拉 node:xx/python:xx。
    # 返回 {"image": "<镜像地址:标签>"}。
    call_api GET "$base/sandbox-image"
    ;;
  search-icons)
    # 从 blade-os 受控图标库浏览图标,按 category 返回该分类下全部图标(带
    # tags),不传就是全量。返回 {"results": [{"name","category","tags"}, ...]}。
    if [ -n "$category" ]; then
      call_api GET "$base/search-icons" -G --data-urlencode "category=$category"
    else
      call_api GET "$base/search-icons"
    fi
    ;;
  up)
    # pnpm 默认用符号链接组织 node_modules(每个包指到 .pnpm 内部版本化目录),
    # 打包上传是"路径 -> 文件内容"的扁平映射,不认识符号链接,直接打包会把这些
    # 符号链接漏掉,新容器里 require() 直接报错(实测验证过)。这里打包前先把
    # node-linker 切到 hoisted 模式、离线重装一遍,把 node_modules 转成没有符号
    # 链接的扁平布局——用的是本地已经装好的 pnpm store,不联网,几秒内完成。
    #
    # 不能只看 --app-dir/项目根:很多全栈模板是 server/ + client/(甚至
    # server/client/ 两层嵌套)各自独立的 pnpm 项目,根本没有根级 pnpm-lock.yaml,
    # 只看根目录的话这段转换形同虚设,符号链接原样打进归档,上传直接被 400 拒绝
    # ——这个坑好几个项目都踩过,而且每次嵌套深度还不一样。这里改成扫描
    # --app-dir 下所有带 pnpm-lock.yaml 的目录(排除 node_modules 内部自己的
    # 锁文件、排除 .git),每个都转一遍;没有 node_modules(还没装依赖)的跳过,
    # 不影响 Python 等其他技术栈,也不会因为找不到 pnpm 项目而报错。
    # 不删 node_modules/.pnpm:pnpm workspace(用 workspace:* 协议互相依赖)里,
    # 各个包自己 node_modules 下指向普通外部依赖的符号链接,不管切没切 hoisted,
    # 只要是在已有安装基础上切模式重装(而不是全新目录第一次装),经常还会继续
    # 指向 .pnpm 内部版本化目录,不是切完就变成真实拷贝(实测验证过:server/
    # 这类 workspace 包下 express 这样的依赖,切完 hoisted 重装、删了 .pnpm之后,
    # 对应的符号链接直接变悬空——是这次真删出来的坑，之前"删了不影响 require()"
    # 是只在没有 workspace 内部依赖的项目上测的，结论不能照搬到 workspace 项目）。
    # 服务端打包时(_build_blade_os_archive)现在会跟进 node_modules 下的目录符号
    # 链接、把目标内容当真实拷贝打进归档，不再要求这里必须先手动摊平/删干净——
    # 该函数自己会跳过 .pnpm 目录本身的整体遍历避免归档膨胀，只按需跟进被引用到
    # 的那部分，这里不用管。
    target_dir="${app_dir:-.}"
    while IFS= read -r -d '' lockfile; do
      pkg_dir="$(dirname "$lockfile")"
      if [ -d "$pkg_dir/node_modules" ]; then
        ( cd "$pkg_dir" && pnpm config set node-linker hoisted --location project && pnpm install --offline ) >&2
      fi
    done < <(find "$target_dir" -name pnpm-lock.yaml -not -path '*/node_modules/*' -not -path '*/.git/*' -print0)

    # 原生模块(带 binding.gyp,比如 better-sqlite3/sharp/bcrypt)缺编译产物就地补
    # 编译——pnpm 默认跳过依赖的原生构建脚本(`pnpm install` 输出里那行 "Ignored
    # build scripts" 就是这个),node_modules 里只有源码没有编译好的 .node 二进制,
    # 打进归档的话容器里 require() 直接崩溃,探活失败后容器又会被回滚删掉,不好排查
    # (实测踩过好几次,agent 每次都要来回摸索半天)。不用 `pnpm approve-builds`/
    # `pnpm rebuild` 修——前者是交互式命令,非交互脚本环境里跑了等于没跑(只打印
    # 菜单就退出,什么都没批准);后者实测甚至会把已经编译好的产物删掉却没能重新
    # 编译成。唯一可靠的办法是绕开 pnpm 的审批机制,直接进包目录用 node-gyp 编译。
    # 不用 `npx --yes node-gyp`:npx 解析 node-gyp 走的是 npm 包解析/registry 路径,
    # 跟 npm 内部自带、专门给自己编译原生依赖用的那份 node-gyp 是两个独立的东西,
    # 互不复用缓存——实测验证过,即便机器上 npm 自带了 node-gyp,一个全新沙盒(从没
    # 跑过 npx node-gyp,~/.npm/_npx 缓存是空的)执行 `npx --yes node-gyp` 一样会
    # 尝试连 registry 解析包,连不通直接卡住超时。而且这里失败只是降级成一条警告
    # 继续往下走,不是致命错误——连不上网、编译没做,归档照样会打包上传,部署后
    # 容器再因为缺 .node 二进制崩掉,跟没做这段修复之前的问题一模一样,只是从
    # "总是崩"变成"离线环境必崩"。改成直接用 npm 自带那份 node-gyp(`npm root -g`
    # 下面 `npm/node_modules/node-gyp`,这个是随 npm 一起装好的,不需要另外联网
    # 解析),找不到才退回 npx(留个兜底,不指望它在离线环境里真能用)。
    bundled_node_gyp="$(npm root -g 2>/dev/null)/npm/node_modules/node-gyp/bin/node-gyp.js"
    while IFS= read -r -d '' gyp; do
      pkg_dir="$(dirname "$gyp")"
      if ! find "$pkg_dir" -maxdepth 3 -name "*.node" 2>/dev/null | grep -q .; then
        echo "编译原生模块: $pkg_dir" >&2
        if [ -f "$bundled_node_gyp" ]; then
          ( cd "$pkg_dir" && node "$bundled_node_gyp" rebuild ) >&2 \
            || echo "警告: $pkg_dir 原生模块编译失败,部署后可能因为缺少编译产物而崩溃" >&2
        else
          ( cd "$pkg_dir" && npx --yes node-gyp rebuild ) >&2 \
            || echo "警告: $pkg_dir 原生模块编译失败,部署后可能因为缺少编译产物而崩溃" >&2
        fi
      fi
    done < <(find "$target_dir" -name binding.gyp -path '*/node_modules/*' -print0 2>/dev/null)

    up_response="$(call_api POST "$base" -H "Content-Type: application/json" -d "$(json_body)")"
    if [ "$wait_for_running" = "true" ]; then
      wait_until_running
    else
      echo "$up_response"
    fi
    ;;
  status)
    call_api GET "$base/$BLADE_SESSION_ID"
    ;;
  verify)
    # verify_url 是服务端算好换算成 host.docker.internal 之后的地址,专门给沙盒
    # 自己连用的——不能让调用方(LLM)自己从 status/up 的响应里挑 service_url
    # 还是 verify_url,实测发生过它两个都不挑、直接拿 service_url 去连,127.0.0.1
    # 在沙盒自己的网络命名空间里连不到宿主机,被误判成"部署验证失败"。这里内部
    # 直接拿对的那个字段去连,不留选择余地。
    status_json="$(call_api GET "$base/$BLADE_SESSION_ID")"
    verify_url="$(echo "$status_json" | python3 -c "import json,sys; print(json.load(sys.stdin).get('verify_url') or '')")"
    if [ -z "$verify_url" ]; then
      echo '{"reachable": false, "http_status": null, "url": null, "reason": "verify_url not ready yet (service may still be starting)"}'
      exit 0
    fi
    http_status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$verify_url" 2>/dev/null || echo "000")"
    if [ "$http_status" = "000" ]; then
      echo "{\"reachable\": false, \"http_status\": null, \"url\": \"$verify_url\"}"
    else
      echo "{\"reachable\": true, \"http_status\": $http_status, \"url\": \"$verify_url\"}"
    fi
    ;;
  logs)
    call_api GET "$base/$BLADE_SESSION_ID/logs" -G --data-urlencode "tail=$tail_lines"
    ;;
  stop|start|retry)
    call_api POST "$base/$BLADE_SESSION_ID/$action"
    ;;
  down)
    call_api DELETE "$base/$BLADE_SESSION_ID"
    ;;
  change-icon)
    call_api PATCH "$base/$BLADE_SESSION_ID/icon" \
      -H "Content-Type: application/json" -d "$(icon_body)"
    ;;
  *)
    echo "未知操作：$action" >&2
    usage >&2
    exit 2
    ;;
esac

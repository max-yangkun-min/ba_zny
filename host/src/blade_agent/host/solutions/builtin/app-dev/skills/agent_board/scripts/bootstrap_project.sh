#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  bootstrap_project.sh --project-id <id>

作用：
  通过 Blade 后端初始化 Agent Board 项目的本地 Git 代码源并安装防误操作 hooks。
EOF
}

project_id=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project-id)
      project_id="${2:-}"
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

if [ -z "$project_id" ]; then
  echo "缺少 --project-id" >&2
  usage >&2
  exit 2
fi
if [ -z "${BLADE_API_URL:-}" ] || [ -z "${BLADE_API_TOKEN:-}" ]; then
  echo "Stop: 当前沙盒缺少 BLADE_API_URL 或 BLADE_API_TOKEN，不能初始化项目仓库。" >&2
  exit 2
fi

api_url="${BLADE_API_URL%/}/api/agent-board/projects/${project_id}/bootstrap"
response_file="$(mktemp)"
trap 'rm -f "$response_file"' EXIT

status="$({
  curl -sS -o "$response_file" -w '%{http_code}' \
    -X POST \
    -H "Authorization: Bearer ${BLADE_API_TOKEN}" \
    "$api_url"
})"

if [ "$status" -lt 200 ] || [ "$status" -ge 300 ]; then
  cat "$response_file" >&2
  echo >&2
  echo "Stop: 项目仓库初始化失败，当前任务不能继续。不要继续探测 API；请先处理上面的错误后重试本脚本。" >&2
  exit 1
fi

python3 - "$response_file" <<'PY'
import json
import sys
from pathlib import Path

data = json.loads(Path(sys.argv[1]).read_text())
project_id = data.get("project_id", "")
repo = (data.get("repo_url") or "").strip()
print(f"看板项目 #{project_id}")
print(f"Local Git: {repo}")
print(f"Main SHA: {data.get('main_sha', '')}")
if not repo or not data.get("main_sha"):
    print("Stop: bootstrap 未返回有效本地代码源，不能创建代码任务。", file=sys.stderr)
    sys.exit(1)
print("--")
print(f"Ready: 本地代码源已就绪，可交给后台智能体执行。Repo: {repo}")
print(
    "Next: bash .agents/skills/agent_board/scripts/start_app_dev_task.sh "
    f"create --project-id {project_id} --title \"<标题>\" --description \"<自包含任务说明>\""
)
PY

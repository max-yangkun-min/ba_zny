#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
用法：
  start_app_dev_task.sh create --project-id <id> --title <标题> --description <自包含任务说明>
  start_app_dev_task.sh update --project-id <id> --task-id <task_id>

作用：
  使用通用 blade kanban 参数，把卡片分配给 app-dev/default 后台智能体并置为 todo。
EOF
}

if [ "$#" -lt 1 ]; then
  usage >&2
  exit 2
fi

mode="$1"
shift
project_id=""
task_id=""
title=""
description=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --project-id)
      project_id="${2:-}"
      shift 2
      ;;
    --task-id)
      task_id="${2:-}"
      shift 2
      ;;
    --title)
      title="${2:-}"
      shift 2
      ;;
    --description)
      description="${2:-}"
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

common_flags=(--agent default --solution-id app-dev --role-id default --status todo)

case "$mode" in
  create)
    if [ -z "$title" ]; then
      echo "create 缺少 --title" >&2
      usage >&2
      exit 2
    fi
    blade kanban create \
      --project-id "$project_id" \
      --title "$title" \
      --description "$description" \
      "${common_flags[@]}"
    ;;
  update)
    if [ -z "$task_id" ]; then
      echo "update 缺少 --task-id" >&2
      usage >&2
      exit 2
    fi
    blade kanban update "$task_id" \
      --project-id "$project_id" \
      "${common_flags[@]}"
    ;;
  *)
    echo "未知动作：$mode" >&2
    usage >&2
    exit 2
    ;;
esac

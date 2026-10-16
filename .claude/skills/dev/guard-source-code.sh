#!/bin/bash

PROJECT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"

if [ -f "$PROJECT_ROOT/.small-mode" ]; then
  exit 0
fi

FILE_PATH=$(cat | jq -r '.tool_input.file_path // empty')

if [ -z "$FILE_PATH" ]; then
  exit 0
fi

RESOLVED_PATH=$(python3 -c "import os,sys; print(os.path.realpath(sys.argv[1]))" "$FILE_PATH")
if echo "$RESOLVED_PATH" | grep -qE '(^|/)docs/specs/'; then
  exit 0
fi

jq -n '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "⛔ 你没有直接修改源代码的权限。请调用 mcp__codex__codex 来完成代码修改。你的角色是产品架构师，不是编码者。"
  }
}'

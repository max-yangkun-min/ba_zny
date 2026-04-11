#!/bin/bash
# PreToolUse hook: 阻止 Claude 直接修改源代码文件（小改动模式除外）
# 允许：docs/specs/ 目录下的文档、小改动模式下的所有文件
# 阻止：所有其他文件的 Write/Edit 操作

PROJECT_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"

# 小改动模式：允许 Claude 直接编辑所有文件
if [ -f "$PROJECT_ROOT/.small-mode" ]; then
  exit 0
fi

FILE_PATH=$(cat | jq -r '.tool_input.file_path // empty')

# 没有 file_path 的调用（如 Edit 的某些形式），放行
if [ -z "$FILE_PATH" ]; then
  exit 0
fi

# 允许 docs/specs/ 目录下的文件（解析符号链接和路径穿越）
RESOLVED_PATH=$(python3 -c "import os,sys; print(os.path.realpath(sys.argv[1]))" "$FILE_PATH")
if echo "$RESOLVED_PATH" | grep -qE '(^|/)docs/specs/'; then
  exit 0
fi

# 阻止其他所有文件
jq -n '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "⛔ 你没有直接修改源代码的权限。请调用 mcp__codex__codex 来完成代码修改。你的角色是产品架构师，不是编码者。"
  }
}'

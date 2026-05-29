#!/usr/bin/env bash
set -euo pipefail

# 复制 V2 专用项目模板到 workspace 隐藏目录。
# _templates 是符号链接（指向 repo 的 coding_templates/vibe-coding-v2/），
# init_runner 在 stage solution_dir 时会跟随符号链接把内容一起复制进
# <workspace>/.agent/solution/_templates，所以容器内能直接访问。
mkdir -p "$WORKSPACE_DIR/.code_templates"
for template_dir in "$SOLUTION_DIR"/_templates/*; do
  [ -d "$template_dir" ] || continue
  template_name="$(basename "$template_dir")"
  rm -rf "$WORKSPACE_DIR/.code_templates/$template_name"
  mkdir -p "$WORKSPACE_DIR/.code_templates/$template_name"
  cp -R "$template_dir/." "$WORKSPACE_DIR/.code_templates/$template_name/"
done

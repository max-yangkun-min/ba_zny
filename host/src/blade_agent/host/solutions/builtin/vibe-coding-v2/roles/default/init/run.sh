#!/usr/bin/env bash
set -euo pipefail

# 复制 coding_templates/basic-app 到 workspace。
# _templates 是符号链接（指向 repo 的 coding_templates/），
# init_runner 在 stage solution_dir 时会跟随符号链接把内容一起复制进
# <workspace>/.agent/solution/_templates，所以容器内能直接访问。
cp -R "$SOLUTION_DIR/_templates/basic-app/." "$WORKSPACE_DIR/"

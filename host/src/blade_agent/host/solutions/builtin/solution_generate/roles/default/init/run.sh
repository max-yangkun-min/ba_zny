#!/usr/bin/env bash
set -euo pipefail


solution_name="${WORKSPACE_DIR}/solution_name"
mkdir -p \
  "${solution_name}/roles/default/init" \
  "${solution_name}/skills"

cat > "${solution_name}/solution.yaml" <<'EOF'
id: my-solution
name: 我的解决方案
manifest_version: 3
version: 0.1.0
description: "说明这个 Solution 解决什么业务问题，例如：自动化生成并审核财务月报"
layout_type: default
initial_mode: executing
skill_tools_enabled: true
roles:
  - default
EOF

cat > "${solution_name}/roles/default/role.yaml" <<'EOF'
id: default
name: 默认角色
version: 0.1.0
description: "默认角色 — 负责处理所有用户请求,根据场景委派给具体技能"
initial_mode: executing
local_skills: []
imported_skills: []
EOF

cat > "${solution_name}/roles/default/AGENTS.md.j2" <<'EOF'
你是(在这里写上本解决方案智能体中文名字)。

当前会话：`{{ session.id }}`

你的核心职责：在这里用一句话写清楚这个角色的核心职责。

---

（在这里编写你的 System Prompt）

## 角色定义

（描述这个 Solution 的角色定位和职责）

## 核心能力

1. （能力一）
2. （能力二）
3. （能力三）

## 工作流程

（描述典型的工作流程步骤）

## 约束与规范

（描述注意事项和约束条件）
EOF

cat > "${solution_name}/roles/default/init/run.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

# 角色初始化脚本
# 在会话首次创建时执行，用于预置环境、创建目录等

# 使用 WORKSPACE_DIR 环境变量获取工作区路径
# 使用 SOLUTION_DIR 环境变量获取 Solution 目录路径

printf "初始化完成\n"
EOF
chmod +x "${solution_name}/roles/default/init/run.sh"

printf "my-solution" > "${solution_name}/.solution_id"

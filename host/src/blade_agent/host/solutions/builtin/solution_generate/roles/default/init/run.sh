#!/usr/bin/env bash
set -euo pipefail

# Solution 制作助手初始化脚本
# 参照 solution_editor 标准：solution_name/ 内只放 Solution 包自身的标准文件
#   solution.yaml                # 清单
#   data/ / resource/ / references/  # 可选：Solution 级共享资源（关系图谱会扫描）
#   skills/                      # 技能目录：每个技能一个子目录（含 SKILL.md）
#   roles/default/
#     ├── role.yaml              # 角色清单
#     ├── AGENTS.md.j2           # 角色系统提示词模板
#     └── init/run.sh            # 角色初始化脚本（本次执行的就是它）
#
# 不要在工作区根目录创建 SKILL.md / tools.py / .skill_id —— 旧 skill_editor 残留。
#
# Solution 本质是技能的集合：技能定义在 skills/<id>/；
# 跨技能共享文件可放在根目录 data/、resource/、references/。

solution_name="${WORKSPACE_DIR}/solution_name"
mkdir -p \
  "${solution_name}/roles/default/init" \
  "${solution_name}/skills"

# 1. solution.yaml 清单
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

# 2. 默认角色清单
cat > "${solution_name}/roles/default/role.yaml" <<'EOF'
id: default
name: 默认角色
version: 0.1.0
description: "默认角色 — 负责处理所有用户请求,根据场景委派给具体技能"
layout_type: default
initial_mode: executing
local_skills: []
imported_skills: []
EOF

# 3. 默认角色的系统提示词模板
# 注意：不要放 "Solution ID / 会话 ID / 工作区 / 模式" 这类 meta 字段。
# LLM 看到这些字段会脑补"我正在测试/预览一个 Solution"而不是"我就是这个 Solution"。
# AGENTS.md.j2 应该只描述业务角色本身。
cat > "${solution_name}/roles/default/AGENTS.md.j2" <<'EOF'
你正在负责「{{ solution.name }}」会话。

当前会话：`{{ session.id }}`
工作区：`{{ workspace_dir }}`

你的核心职责：{{ solution.description or '在这里用一句话写清楚这个角色的核心职责。' }}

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

# 4. 角色初始化脚本（用户可在此自定义 Solution 启动时的初始化逻辑）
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

# 5. 占位 solution id（发布时据此识别）
printf "my-solution" > "${solution_name}/.solution_id"

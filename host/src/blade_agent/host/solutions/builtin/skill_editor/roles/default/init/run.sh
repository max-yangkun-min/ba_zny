#!/usr/bin/env bash
set -euo pipefail

skill_data="${WORKSPACE_DIR}/skill_data"
# 资源不再硬触发写进 skill_data/resource/*.json（改由智能体用 `blade resource get`
# 按需取、自行融入流程），所以脚手架不再预建 resource/ 目录。只留 scripts/。
mkdir -p "${skill_data}/scripts"

cat > "${skill_data}/SKILL.md" <<'EOF'
---
name: skill_data
description: "待完善"
---

## 何时使用

（待完善）

## 执行流程

```mermaid
flowchart TD
    A[开始] --> B[待完善]
    B --> C[结束]
```
EOF

printf "skill_data" > "${skill_data}/.skill_id"
printf "__all__ = []\n" > "${skill_data}/tools.py"

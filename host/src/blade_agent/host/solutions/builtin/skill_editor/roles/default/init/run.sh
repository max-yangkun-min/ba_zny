#!/usr/bin/env bash
set -euo pipefail

skill_data="${WORKSPACE_DIR}/skill_data"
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

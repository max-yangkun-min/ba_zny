#!/usr/bin/env bash
set -euo pipefail
PRD_FILE="$WORKSPACE_DIR/prd.md"
if [ ! -f "$PRD_FILE" ]; then
  cat > "$PRD_FILE" <<'MD'
# 产品需求文档 (PRD)

> 待填充

## 1. 项目概述

## 2. 功能模块

## 3. 需求详情

## 4. 用户故事

## 5. 附录
MD
fi

# 需求文档

## 简介

修复 pi-prototype workspace 的多个问题，并重构 plan.yaml 格式以支持嵌套结构。

## 需求

### 需求 1-4（已完成）

workspace 目录结构重组、session 隔离、.gitignore、子智能体 task_plan.md — 均已在前一次迭代中实现。

### 需求 5 - plan.yaml 支持嵌套结构

**用户故事：** 作为根智能体，我希望 plan.yaml 支持顶层 title/description 和递归嵌套步骤，以便表达复杂任务层次。

#### 验收标准

1. plan.yaml 应包含顶层 `title` 和 `description` 字段
2. 每个步骤可包含 `description` 字段
3. 每个步骤可包含 `steps` 子数组，支持无限层级递归嵌套
4. LLM 自由写 YAML，写完后系统进行格式校验并返回具体错误信息
5. 去掉 TypeBox schema 约束，改为运行时手动校验
6. 所有层级的步骤都有独立的 status 字段（状态追踪逻辑暂不完善，后续迭代）

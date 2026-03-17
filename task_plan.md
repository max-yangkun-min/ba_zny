# Task Plan: plan.yaml 规划模式改造

## Goal
将规划模式的存储、解析、提示词、前端可视化与测试全部从 `PLAN.md` Markdown 方案切换到 `plan.yaml`，并完成校验、同步与遗留目录清理。

## Current Phase
Phase 5

## Phases

### Phase 1: 需求与现状梳理
- [x] 读取需求、设计与实施计划
- [x] 读取受影响代码与测试
- [x] 记录关键约束到 findings.md
- **Status:** complete

### Phase 2: 核心后端改造
- [x] 重写 `tasks.py` 的 YAML 校验与加载
- [x] 更新 `tools.py` 的规划模式工具链
- [x] 更新 `engine.py` / `fork.py` / TUI 对 `plan.yaml` 的引用
- **Status:** complete

### Phase 3: 前端解析与依赖更新
- [x] 安装 `js-yaml` 与类型声明
- [x] 重写计划树与消息解析
- [x] 更新 mock 数据与关联类型
- **Status:** complete

### Phase 4: 测试与清理
- [x] 重写 YAML 测试数据
- [x] 删除旧 spec 目录
- [x] 运行针对性测试并修复失败
- **Status:** complete

### Phase 5: 交付
- [x] 复核变更
- [ ] 输出代码或测试结果
- **Status:** in_progress

## Key Questions
1. 当前后端/前端对 `PLAN.md` 的耦合点分别在哪里？
2. `plan.yaml` 的最小合法结构与严格拒绝规则如何在写入工具层统一执行？

## Decisions Made
| Decision | Rationale |
|----------|-----------|
| 以 `tasks.md` 的任务顺序实施 | 降低跨层改动带来的返工 |
| 前端计划树根节点使用 YAML 的 `title` | 在不改动 `PlanVisualization` 类型的前提下保留计划标题语义 |

## Errors Encountered
| Error | Attempt | Resolution |
|-------|---------|------------|
|       | 1       |            |

## Notes
- 每完成 `tasks.md` 一项同步更新 `progress.md`
- 忽略非预期 YAML 字段，不将其视为校验错误

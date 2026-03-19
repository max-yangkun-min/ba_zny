# 需求文档

## 简介

pi-prototype TUI 的 `/session` 命令仅显示 root agent 的 LLM 费用和 token 使用量，不包含 child agent 的消耗。需要汇总所有 agent 的费用，使用户能看到完整的 session 级别成本。

## 需求

### 需求 1 - 全局费用汇总

**用户故事：** 作为开发者，我想要在 TUI 中看到所有智能体（root + child）的汇总费用，以便准确了解一次多智能体执行的总成本。

#### 验收标准

1. 当用户在 TUI 中执行 `/cost` 命令时，系统应该显示所有 agent（root + child）的 token 使用量和费用汇总
2. 当存在 child agent 时，`/cost` 命令应该同时显示每个 agent 的独立费用明细
3. 当新的 child agent 完成执行后，如果用户再次查询费用，汇总数据应该反映最新的全部消耗
4. 当所有 agent 的总 token 和总费用均为 0 时，`/cost` 命令应该显示零费用的提示信息

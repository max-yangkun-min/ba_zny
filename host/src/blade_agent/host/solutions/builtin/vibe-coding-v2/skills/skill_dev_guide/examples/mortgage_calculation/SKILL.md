---
name: 房贷计算
description: >-
  当用户需要测算住房贷款月供、总利息、还款计划，或比较等额本息与等额本金方案时使用
---

# 房贷计算

## 何时使用

当用户提出以下需求时使用本 Skill：

- 计算商业贷款、公积金贷款或组合贷款的月供。
- 比较等额本息和等额本金两种还款方式。
- 根据贷款金额、年利率、年限和还款方式生成还款计划。
- 解释月供、总利息、本息合计和首月/末月还款差异。

不要用于审批贷款、预测未来利率或替代银行正式报价。结果仅用于测算和方案比较。

## 输入要求

执行前确认以下信息：

- 贷款本金。
- 贷款年限或期数。
- 年利率。
- 还款方式：等额本息、等额本金，或两者对比。
- 如用户要求组合贷款，分别确认商业贷款和公积金贷款的本金、利率、年限。

如果用户缺少必要信息，先一次性列出缺失项并请用户补充。不要自行编造利率或贷款年限。

## 工具与环境变量

使用本 Skill 随带的 MCP stdio 工具 `mortgage_calculator` 进行确定性计算。通过 `mcp2cli` 调用：

```bash
mcp2cli --mcp-stdio "python scripts/mortgage_mcp.py" --list
mcp2cli --mcp-stdio "python scripts/mortgage_mcp.py" calculate-mortgage --help
```

从 Skill 目录执行上述命令。`mcp2cli` 会启动 `scripts/mortgage_mcp.py`，通过 stdio 连接 MCP server，并把 MCP tools 暴露成 CLI 子命令。工具实现位于 `scripts/mortgage_mcp.py`，使用 MCP Python SDK 的 `FastMCP`；依赖声明见 `requirements.txt`。

调用示例：

```bash
mcp2cli --mcp-stdio "python scripts/mortgage_mcp.py" calculate-mortgage \
  --principal 1000000 \
  --annual-rate 3.5 \
  --years 30 \
  --repayment-method equal_payment
```

主要工具：

- `calculate_mortgage`：计算单笔贷款的月供、总利息、本息合计和还款明细。
- `compare_repayment_methods`：对比等额本息与等额本金。
- `calculate_combined_loan`：计算商业贷款 + 公积金贷款的组合贷款。

工具默认只返回还款明细预览；用户要求完整明细时，将 `include_schedule` 设为 `true`。

本 Skill 不需要额外环境变量。

## 执行流程

```mermaid
flowchart TD
    A[接收房贷测算需求] --> B{信息是否完整}
    B -- 否 --> C[列出缺失项并请求补充]
    B -- 是 --> D{是否需要组合贷款}
    D -- 是 --> E[分别整理商贷和公积金贷款参数]
    D -- 否 --> F[整理单笔贷款参数]
    E --> G[调用 mortgage_calculator 工具]
    F --> G
    G --> H[检查计算结果和输入是否一致]
    H --> I[输出月供、总利息、本息合计和关键解释]
    I --> J[提示结果仅用于测算]
```

1. 识别用户要计算单一方案、对比方案，还是组合贷款。
2. 检查本金、年限、年利率和还款方式是否完整。
3. 将用户输入转换为工具参数，不改变数值单位。
4. 调用 MCP stdio 工具完成计算。
5. 用业务语言解释结果，避免只贴表格。

## 输出要求

输出应包含：

- 用户输入摘要。
- 每种方案的月供或首月/末月月供。
- 总利息、本息合计。
- 如为对比，说明哪种方案前期压力更大、总利息更低。
- 一句风险提示：测算结果不代表银行最终审批或放款结果。

如输出还款明细表，默认只展示前 3 期和最后 3 期；用户要求完整明细时再输出完整表格或文件。

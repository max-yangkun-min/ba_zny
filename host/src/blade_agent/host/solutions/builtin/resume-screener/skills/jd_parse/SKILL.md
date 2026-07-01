---
name: JD解析
description: >-
  当需要把岗位 JD 文本解析为结构化岗位要求（硬性条件、加分项权重、岗位画像）时使用
---

# JD 解析技能

## 何时使用

收到用户提交的岗位 JD 文本后，需要将其解析为结构化岗位要求，供后续简历匹配打分使用。

不适用场景：简历匹配打分（用 `resume_match` 技能）、最终排序输出。

## 执行流程

```mermaid
flowchart TD
  A[接收 JD 文本] --> B[提取硬性条件 hard[]]
  B --> C[提取加分项 bonus[] 并分配权重]
  C --> D[生成岗位画像 profile]
  D --> E[保存 job_requirements.json]
  E --> F[更新 state.json pipeline]
```

### 步骤说明

1. **通读 JD 文本**，识别其中所有显式或隐式的要求条件。

2. **提取硬性条件 `hard[]`**：
   - 每条为 `{ name, standard }` 格式。
   - `name`：条件名称，如「学历」「工作年限」「证书」。
   - `standard`：具体标准，如「本科及以上」「≥3年后端」「PMP」。
   - 硬性条件 = JD 中明确要求「必须满足」的门槛条件，任一不满足即淘汰。
   - 如果 JD 没有明确区分硬性/加分，将学历、工作年限、必备证书等视为硬性，将技能、项目经验、行业经验等视为加分。

3. **提取加分项 `bonus[]`**：
   - 每条为 `{ name, weight, criteria }` 格式。
   - `name`：加分项名称，如「后端技术栈」「项目规模」「行业经验」。
   - `weight`：权重（整数），所有加分项权重合计必须 = 100。
   - `criteria`：说明什么算满足（1）、部分满足（0.5）、不满足（0）。
   - 权重分配原则：JD 中更强调的项给更高权重；如果 JD 没有明确优先级，按常见招聘逻辑分配（核心技术 > 项目经验 > 行业经验 > 软技能）。

4. **生成岗位画像 `profile`**：一句话概括这个岗位在找什么样的人。

5. **保存结果**到 `job_requirements.json`：
   ```json
   {
     "profile": "一句话岗位画像",
     "hard": [
       { "name": "学历", "standard": "本科及以上" },
       { "name": "工作年限", "standard": "≥3年后端" }
     ],
     "bonus": [
       { "name": "后端技术栈", "weight": 30, "criteria": "满足=精通 Java/Go/Python 中至少一门且有生产项目；部分=了解但不深入；不满足=无后端经验" }
     ]
   }
   ```

6. **更新 `.ui/state.json`**：
   - pipeline 中「解析」步骤状态设为 `done`。
   - meta.position 设为从 JD 中提取的岗位名称。

## 输入要求

- JD 文本（由创建表单的 textarea 传入，作为 intent）。

## 输出要求

- `job_requirements.json`：包含 `profile`、`hard[]`、`bonus[]` 三个字段，bonus 权重合计 = 100。
- `.ui/state.json` 中 pipeline 解析步骤完成，meta.position 已设置。

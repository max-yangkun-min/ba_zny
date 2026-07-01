---
name: 简历匹配打分
description: >-
  当需要逐份读取简历、对照岗位要求进行硬性核对和加分评分、排序并给出初筛结论时使用
---

# 简历匹配打分技能

## 何时使用

JD 已解析为 `job_requirements.json` 后，需要逐份读取候选人简历、对照岗位要求打分、给出初筛结论并排序输出。

不适用场景：JD 解析（用 `jd_parse` 技能）。

## 执行流程

```mermaid
flowchart TD
  A[读取 job_requirements.json] --> B[逐份读取简历]
  B --> C[解析简历基本信息 basic]
  C --> D[硬性核对 hardCheck[]]
  D --> E{任一 pass=false?}
  E -- 是 --> F[conclusion=不通过]
  E -- 否 --> G{有存疑硬性?}
  G -- 是 --> H[conclusion=待定]
  G -- 否 --> I[加分评分 bonusScore[]]
  I --> J[计算 total]
  J --> K{total >= 75?}
  K -- 是 --> L[conclusion=通过]
  K -- 否 --> M{total >= 60?}
  M -- 是 --> N[conclusion=待定]
  M -- 否 --> O[conclusion=不通过]
  F --> P[更新 meta 计数]
  H --> P
  L --> P
  N --> P
  O --> P
  P --> Q{还有简历?}
  Q -- 是 --> B
  Q -- 否 --> R[排序]
  R --> S[生成 ranking.html]
  R --> T[对话输出 Markdown 表]
  S --> U[更新 pipeline 完成]
  T --> U
```

### 步骤说明

#### 1. 读取岗位要求

读取 `job_requirements.json`，获取 `hard[]`、`bonus[]`、`profile`。

#### 2. 逐份读取简历

- 用 Read 工具读取每份简历文件（PDF/DOCX 会自动解析）。
- 从简历中提取基本信息 `basic`：
  ```json
  {
    "学历": "硕士",
    "专业": "计算机科学",
    "总工作年限": "5年",
    "关键技能": ["Java", "Spring Boot", "MySQL", "Redis"],
    "代表项目": ["XX 电商平台后端重构", "YY 支付系统"]
  }
  ```
- **不臆造**：简历没写的字段标为「未提及」，不能脑补。

#### 3. 硬性核对 `hardCheck[]`

逐条核对岗位的 `hard[]` 条件：
```json
{ "condition": "学历", "pass": true, "note": "简历写明硕士，满足本科及以上" }
```
- `pass: true`：简历明确满足。
- `pass: false`：简历明确不满足。
- `pass: null` + `note: "简历未提及学历信息"`：存疑（简历没写清）。
- 每条 `note` 必须引用简历中的具体内容作为依据。

#### 4. 确定结论（硬性一票否决 + 存疑处理）

- 任一 `hardCheck` 的 `pass = false` → `conclusion = 不通过`（无论加分多高）。
- 任一 `hardCheck` 的 `pass = null`（存疑）→ `conclusion = 待定`（不直接淘汰）。
- 所有 `hardCheck` 的 `pass = true` → 进入加分评分。

#### 5. 加分评分 `bonusScore[]`

逐个加分项评分，满足度 ∈ {0, 0.5, 1}：
```json
{ "item": "后端技术栈", "score": 28, "evidence": "简历提及精通 Java、Spring Boot，有 3 个生产项目，满足 criteria 中'精通且有生产项目'" }
```
- `score = weight × 满足度`（如 weight=30，满足度=1 → score=30；满足度=0.5 → score=15）。
- `evidence` 必须引用简历中的具体内容，不能臆造。

#### 6. 计算总分 `total`

```
total = Σ(weight_i × 满足度_i)
```
结果即为 0–100（因为权重合计 = 100，满足度最大 = 1）。

#### 7. 结论阈值

| 条件 | 结论 |
|------|------|
| 硬性全过且 total ≥ 75 | 通过 |
| 硬性全过且 60 ≤ total < 75 | 待定 |
| 硬性全过且 total < 60 | 不通过 |
| 硬性存疑（pass=null） | 待定 |
| 硬性不通过（任一 pass=false） | 不通过 |

#### 8. 生成理由 `reason` 和风险 `risks[]`

- `reason`：一句话概括为什么是这个结论。
- `risks[]`：风险点列表，包括但不限于：
  - 空窗期（简历中有较长未工作时间）
  - 频繁跳槽（短时间内多次更换工作）
  - 信息缺失（关键信息未提及）
  - 经验与要求不完全匹配

#### 9. 更新 meta 计数

**每处理完一份简历**，更新 `.ui/state.json` 的 meta：
- `total` = 已处理简历份数
- `passed` = 结论为「通过」的数量
- `pending` = 结论为「待定」的数量
- 同时更新 pipeline 打分步骤状态。

#### 10. 排序

所有简历处理完毕后，按以下规则排序：
1. 先按结论：通过 > 待定 > 不通过
2. 同结论内按 `total` 降序

更新 pipeline 排序步骤为完成。

#### 11. 生成排名表

**生成 `ranking.html`**：包含排序后的候选人排名表，每行可点击展开明细：
- 排名列：排名、姓名、总分、结论（通过绿/待定黄/不通过灰）
- 展开明细：硬性逐条 ✓/✗/存疑 + 说明、加分逐项得分与依据、风险点列表

**同时在对话中输出 Markdown 排名表**（简表：排名、姓名、总分、结论、一句话理由）。

#### 12. 完成

更新 pipeline 完成步骤为 `done`。

## 输入要求

- `job_requirements.json`（由 jd_parse 技能生成）
- 简历文件（PDF/DOCX，位于工作区根目录）

## 输出要求

- `ranking.html`：含排序表 + 点开明细的交互页面
- 对话中输出 Markdown 排名表摘要
- `.ui/state.json`：pipeline 全部完成，meta 计数正确
- 每份简历的评估数据结构：
  ```json
  {
    "basic": { "学历", "专业", "总工作年限", "关键技能[]", "代表项目[]" },
    "hardCheck[]": [{ "condition", "pass", "note" }],
    "bonusScore[]": [{ "item", "score", "evidence" }],
    "total": 0-100,
    "conclusion": "通过|待定|不通过",
    "reason": "一句话理由",
    "risks": ["风险点1", "风险点2"]
  }
  ```

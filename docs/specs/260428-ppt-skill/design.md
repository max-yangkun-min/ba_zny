# 技术设计

## 1. 设计目标

为 blade-agent 新增一个独立 skill：**`PPT生成与编辑`**，采用与 MiniMax `pptx-generator` 相近的主链路：

1. 先生成每页独立的 `slide-xx.js`
2. 再生成 `compile.js`
3. 使用 `node` + `pptxgenjs` 编译为最终 `.pptx`

同时结合 blade-agent 当前已链接 skill 的运行方式，保留 Python `tools.py` 作为编排入口，使 skill 能平滑接入现有 `SkillRegistry` 和 session skill 快照机制。

首版重点：

- 做通“从 0 生成 PPT”
- 做通“基于模板线索重建 PPT”
- 明确模板分析、模板列表、生成校验三类辅助能力

首版不做：

- 任意复杂 PPT 的原位 XML 深度编辑
- SmartArt / 动画 / 嵌入媒体 / 母版特效的高保真还原

---

## 2. skill 目录结构

目标目录：

```text
/home/ligui/workspace/skill_registry_data/daily/skills/PPT生成与编辑/
├── metadata.json
├── requirements.md
├── design.md
└── versions/
    └── 1.0.0/
        ├── SKILL.md
        ├── tools.py
        ├── references/
        │   ├── slide-types.md
        │   ├── design-system.md
        │   ├── editing-guide.md
        │   └── qa-checklist.md
        ├── templates/
        │   └── pptx/
        │       ├── 01_商务汇报模板.pptx
        │       ├── 02_项目进展模板.pptx
        │       └── 03_数据分析模板.pptx
        └── runtime/
            └── package.json（如需要）
```

设计约束：

- `metadata.json` 负责版本索引
- `versions/1.0.0/` 是真正执行 skill 的版本目录
- `references/` 保存页型、设计系统、编辑与 QA 说明
- `templates/` 保存内置模板
- `runtime/` 仅在需要隔离 Node 依赖时启用；若运行环境已有可用 `pptxgenjs`，可省略

---

## 3. 架构概览

```mermaid
flowchart TD
  U[用户请求] --> T[tools.py]
  T --> R{action}

  R -->|create| O1[生成 outline 与 slide specs]
  R -->|edit/apply_template| O2[分析模板或现有PPT]

  O1 --> G[生成 slides/slide-xx.js]
  O2 --> G
  G --> C[生成 slides/compile.js]
  C --> N[调用 node + pptxgenjs 编译]
  N --> P[输出 .pptx]
  P --> Q[执行 QA 校验]
  Q --> S[返回结果]

  T --> L[list_ppt_templates]
  T --> I[inspect_ppt_template]
```

---

## 4. 工具设计

### 4.1 `operate_pptx`

统一主入口，负责创建、编辑、套模板与最终编译。

#### 建议参数

- `action: str`
  - `create | edit | apply_template`
- `output_path: str`
- `title: str | None`
- `slides: list[dict] | None`
- `source_path: str | None`
- `template_path: str | None`
- `template_name: str | None`
- `replacements: dict[str, Any] | None`
- `edit_plan: list[dict] | None`
- `theme: str | None`
- `backup: bool`

#### 核心职责

1. 校验输入参数
2. 解析模板来源（用户模板 / 内置模板 / 默认模板）
3. 生成 slide specs
4. 落盘 `slide-xx.js`
5. 落盘 `compile.js`
6. 触发 Node 编译
7. 做结果校验并返回

---

### 4.2 `inspect_ppt_template`

输入现有 PPT，输出模板分析结果。

#### 输出建议

- `slide_count`
- `titles`
- `placeholders`
- `layout_hints`
- `recommended_edit_plan`
- `recommended_template_strategy`

#### 用途

- 帮助 Agent 在编辑前理解已有 PPT
- 帮助 `operate_pptx(action=edit)` 选择“提取后重建”的策略

---

### 4.3 `list_ppt_templates`

列出技能自带模板。

#### 输出建议

- `name`
- `path`
- `description`
- `is_default`

---

## 5. 两种模式的实现策略

### 5.1 模式 A：从 0 创建

输入：

- 标题
- 页数预期
- 结构化 slide 内容
- 主题风格

流程：

1. 规范化 `slides[]`
2. 为每一页选择页型：`cover / toc / section / content / summary`
3. 生成对应 `slide-xx.js`
4. 生成 `compile.js`
5. 编译 `.pptx`
6. QA 校验

### 5.2 模式 B：基于模板编辑

首版采用**模板提取后重建**，不强做原位 XML 深改。

输入来源：

1. 用户提供的 `source_path`
2. 技能自带 `template_name` / `template_path`

流程：

1. 分析 PPT 文本与结构
2. 提取页面标题、层级、常见布局、配色线索
3. 生成新的 slide specs
4. 重新生成 `slide-xx.js`
5. 重新生成 `compile.js`
6. 编译出新的 `.pptx`

收益：

- 首版复杂度可控
- 更贴近 MiniMax 的“模块化生成”路线
- 中间产物更容易调试

代价：

- 不保证母版、动画、复杂对象的完全继承

---

## 6. slide JS 文件规范

每一页输出一个完整 JS 模块。

### 6.1 文件结构

```javascript
const pptxgen = require("pptxgenjs")

const slideConfig = {
  type: "cover",
  index: 1,
  title: "标题"
}

function createSlide(pres, theme) {
  const slide = pres.addSlide()
  // ...
  return slide
}

module.exports = { createSlide, slideConfig }
```

### 6.2 首版约束

- `createSlide` 必须同步
- 色值统一使用不带 `#` 的 6 位 hex
- 页号逻辑统一由 slide 文件自身或共享 helper 生成
- 禁止在文件中写复杂动态外部依赖

---

## 7. compile.js 设计

`compile.js` 负责：

1. 初始化 `pptxgenjs`
2. 设置 layout、author、title 等元信息
3. 注入统一 `theme`
4. 顺序加载 `slide-xx.js`
5. 写出最终 `.pptx`

示意：

```javascript
const pptxgen = require("pptxgenjs")
const pres = new pptxgen()
pres.layout = "LAYOUT_16x9"

const theme = {
  primary: "22223b",
  secondary: "4a4e69",
  accent: "9a8c98",
  light: "c9ada7",
  bg: "f2e9e4"
}

for (let i = 1; i <= slideCount; i++) {
  const num = String(i).padStart(2, "0")
  require(`./slide-${num}.js`).createSlide(pres, theme)
}

pres.writeFile({ fileName: outputPath })
```

---

## 8. 模板分析设计

### 8.1 优先链路

1. `markitdown` 提取文本
2. Python 读取 `.pptx` 文本与标题
3. 组合出结构化分析结果

### 8.2 分析内容

- 页数
- 每页标题
- 常见文本区块
- 是否存在目录页 / 章节页 / 总结页
- 是否可推断整体风格（商务、项目、数据）

### 8.3 首版不做

- 完整解析图形层级与所有 shape 关系
- 原始 XML rel 级别 slide 复制

---

## 9. 主题与页型系统

### 9.1 主题

首版建议内置：

- `business`
- `project-status`
- `data-story`

主题负责定义：

- 主色 / 辅色 / 强调色 / 背景色
- 标题字体 / 正文字体
- 页码样式
- 常见卡片或分隔样式

### 9.2 页型

首版固定支持：

- `cover`
- `toc`
- `section`
- `content`
- `summary`

其中 `content` 建议支持至少：

- `bullet`
- `two-column`
- `cards`
- `image-text`
- `key-metrics`

---

## 10. 文件输出结构

建议在执行时输出：

```text
<workdir>/
└── pptx_build/
    └── <task_id>/
        ├── slides/
        │   ├── slide-01.js
        │   ├── slide-02.js
        │   └── compile.js
        ├── temp/
        ├── output/
        │   └── final.pptx
        └── analysis/
            └── template-inspection.json
```

说明：

- `slides/` 保留中间 JS
- `output/` 放最终产物
- `analysis/` 放模板分析结果，便于追溯

---

## 11. 错误处理

建议统一错误码：

- `INVALID_INPUT`
- `TEMPLATE_NOT_FOUND`
- `SOURCE_PPT_NOT_FOUND`
- `JS_RENDER_FAILED`
- `PPTX_COMPILE_FAILED`
- `QA_CHECK_FAILED`

返回结构至少包含：

- `code`
- `message`
- `details`
- `output_path`
- `intermediate_dir`

---

## 12. 测试策略

### 12.1 生成链路

- create 最小用例：2~3 页 PPT
- create 标准用例：封面 + 目录 + 内容 + 总结

### 12.2 模板链路

- inspect 内置模板
- inspect 用户模板
- apply_template 使用内置模板生成新文件
- edit 基于用户 PPT 分析后重建新文件

### 12.3 失败链路

- 缺少模板
- 输出路径非法
- Node 不可用
- `pptxgenjs` 依赖缺失
- 编译成功但 QA 检查失败

---

## 13. 风险与缓解

### 风险 1：Node / `pptxgenjs` 运行环境不一致

缓解：

- 在 skill 文档中明确依赖
- 尽量做运行前检查
- 首版报错信息写清依赖缺失原因

### 风险 2：模板编辑期望过高

缓解：

- 文档中明确首版是“提取模板线索后重建”
- 不承诺复杂模板的无损继承

### 风险 3：中间文件过多

缓解：

- 统一目录输出
- 返回中间目录路径
- 后续再决定是否增加清理机制

---

## 14. 结论（首版）

本方案在技术上选择：

- **主链路贴近 MiniMax：slide JS + compile.js + pptxgenjs**
- **接入方式贴近 blade-agent：Python tools.py 统一编排**
- **模板编辑首版适当简化：模板提取后重建，而不是 XML 深度原位修改**

这样可以在不偏离参考仓库核心思路的前提下，把首版范围控制在可实现、可验证、可维护的尺度内。

---

## 15. 版式多样性增强（针对"从 0 生成"模式）

首版交付后，发现"从 0 生成"路径下相同 JSON 输入恒定产出相同 JS 模板，导致 deck 内版式高度雷同。本节定义一套增量增强方案，由两个阶段组成：

- **阶段 A — 扩容 + 规则层**：保持 Python 渲染骨架，把"版式池、style recipe、调色板库、相邻页轮换、多样性 QA"作为组合规则一次性补齐，覆盖 70% 的多样性收益。
- **阶段 B — Freeform JS 路径**：在 `slides[]` 引入 `freeform` 页型，允许 LLM 直接写 pptxgenjs 片段，由 `tools.py` 安全注入到标准 slide 模板中。

两阶段共享同一份 `theme` 契约、同一份 `compile.js`、同一份 QA 流程。

---

## 16. 内容页版式池扩展

### 16.1 现状

当前 `content.layout` 仅 5 个枚举：`bullet | two-column | cards | image-text | key-metrics`，每个枚举对应 Python 中一段固定 JS 模板，相同输入恒定产出相同布局。

### 16.2 目标版式池（共 15 类）

| layout | 说明 | 触发字段 / 推断条件 |
|---|---|---|
| `bullet` | 单栏要点（保留） | 仅有 `bullets` |
| `two-column` | 左右双栏对比（保留） | 提供 `left.items` + `right.items` |
| `cards` | 3–4 张并列卡片（保留） | 提供 `cards[]`，长度 ≤ 4 |
| `image-text` | 单图 + 文字（保留） | 提供 `image_path` 且 `bullets` 短 |
| `key-metrics` | 顶端 4 个数字 + 解读（保留） | 提供 `metrics[]` |
| `icon-rows` | 图标圆形 + 标题 + 描述行 | 提供 `cards[]` 且每张含 `icon` |
| `stat-hero` | 单巨型数字 + 副标题 + 注解 | `metrics[]` 长度=1 |
| `timeline` | 横向时间轴 + 节点说明 | 提供 `steps[]` 或 `timeline[]` |
| `quote-pull` | 大块引言 + 出处 | 提供 `quote.text` + `quote.source` |
| `grid-2x2` | 2×2 主题色块网格 | `cards[]` 长度=4 且无图标 |
| `half-bleed-image` | 半幅大图 + 半幅文字 | `image_path` 且 `image_layout="half"` |
| `progress-rings` | 多个百分比环形指标 | `metrics[].value` 全部带 `%` |
| `comparison-matrix` | 多行多列对比表 | 提供 `comparison.headers` + `rows` |
| `sidebar-callout` | 左侧窄边栏强调一句话 + 右侧正文 | 提供 `callout` + `bullets` |
| `big-quote` | 全屏巨号引言 | 提供 `quote.text` 且无其他正文 |

### 16.3 数据模型扩展

`_normalize_slide` 新增可选字段：

- `quote: {text: str, source?: str}`
- `steps: list[{title: str, description?: str}]`
- `comparison: {headers: list[str], rows: list[list[str]]}`
- `callout: str`
- `image_layout: "left" | "right" | "half" | "background"`
- `cards[].icon: str`（icon-rows 触发条件）

### 16.4 自动推断规则

`_infer_layout(slide)` 在 LLM 未显式给 `layout` 时按下述顺序匹配，命中即停：

1. `quote.text` 长度 > 60 且无其他正文 → `big-quote`
2. `quote.text` 存在 → `quote-pull`
3. `metrics` 长度 = 1 → `stat-hero`
4. `metrics` 全部含 `%` 且长度 ≥ 3 → `progress-rings`
5. `metrics` 长度 ≥ 2 → `key-metrics`
6. `comparison.rows` 存在 → `comparison-matrix`
7. `steps` / `timeline` 存在 → `timeline`
8. `callout` + `bullets` → `sidebar-callout`
9. `cards` 含 icon → `icon-rows`
10. `cards` 长度 = 4 → `grid-2x2`
11. `cards` 长度 ≤ 4 → `cards`
12. `image_path` + `image_layout="half"` → `half-bleed-image`
13. `image_path` → `image-text`
14. `left.items` + `right.items` → `two-column`
15. 兜底 → `bullet`

### 16.5 渲染器拆分

每种 layout 对应一个 `_render_<layout>(slide_spec, theme, recipe)` 函数，统一接收 `slide_spec` + `theme` + `style_recipe`，返回该页的 JS 字符串片段。`tools.py` 通过 `_LAYOUT_RENDERERS: dict[str, Callable]` 分发。新增 layout 时只需新增一个渲染函数 + 注册项，不动主流程。

---

## 17. 封面 / 章节 / 目录 / 总结页变体

### 17.1 变体表

| 页型 | 变体编号 | 说明 |
|---|---|---|
| cover | `cover-asym` | 左侧大标题 + 右侧色块 / 图形 |
| cover | `cover-center` | 居中大标题 + 上下两条装饰线 |
| cover | `cover-overlay` | 半幅深色背景 + 反白标题 |
| toc | `toc-numbered` | 编号 + 章节名竖排 |
| toc | `toc-grid-2col` | 双列编号网格 |
| toc | `toc-cards` | 章节名做成 3–4 张卡片 |
| section | `section-bigno` | 超大编号居中 + 章节标题在下 |
| section | `section-block` | 左侧色块 + 编号 + 右侧标题 |
| section | `section-bleed` | 整页主色铺底 + 反白标题 |
| summary | `summary-checklist` | 勾号要点列表 |
| summary | `summary-cta` | 行动项 + 联系方式 |
| summary | `summary-thanks` | 居中"致谢" + 联系信息 |

### 17.2 变体选择策略

- 每份 deck 在编译前由 `_choose_variants(theme, style_recipe, slide_count)` 抽签确定该 deck 的变体组合。
- **cover / section** 变体在同一 deck 内**保持一致**（避免观感跳跃）。
- **toc / summary** 各自独立选一种变体。
- `theme` 提供推荐变体优先级，例如 `tech → cover-overlay`、`patriotic → cover-asym`、`minimal → cover-center`，但允许通过 `cover_variant` / `section_variant` 等参数显式覆盖。

---

## 18. Style Recipe 层

### 18.1 目标

在不动 `theme` 配色的前提下，仅通过圆角、padding、间距三组数值就把同一主题派生出 4 种观感。Style recipe 与 layout、变体均**正交**。

### 18.2 数值规范（与 MiniMax `design-system.md` 对齐）

| recipe | 圆角 small / medium / large | element padding | element gap | page margin |
|---|---|---|---|---|
| `sharp` | 0 / 0.03 / 0.05 | 0.10 ~ 0.15 | 0.10 ~ 0.20 | 0.30 |
| `soft` | 0.05 / 0.08 / 0.12 | 0.15 ~ 0.20 | 0.15 ~ 0.25 | 0.40 |
| `rounded` | 0.10 / 0.15 / 0.25 | 0.20 ~ 0.30 | 0.25 ~ 0.40 | 0.50 |
| `pill` | 0.20 / 0.30 / 0.50 | 0.25 ~ 0.40 | 0.30 ~ 0.50 | 0.60 |

### 18.3 默认映射

未显式传 `style_recipe` 时，按主题语义自动选：

- `business` / `project-status` → `soft`
- `data-story` → `sharp`
- `tech` → `soft`
- `minimal` → `rounded`
- `patriotic` → `sharp`

### 18.4 注入方式

`compile.js` 注入扩展后的 theme 对象，在原有 5 键基础上新增 `recipe` 节点：

```javascript
const theme = {
  primary: "...", secondary: "...", accent: "...", light: "...", bg: "...",
  recipe: {
    name: "soft",
    radius: { sm: 0.05, md: 0.08, lg: 0.12 },
    padding: 0.18,
    gap: 0.20,
    pageMargin: 0.40
  }
};
```

所有 layout 渲染器统一引用 `theme.recipe.radius.md`、`theme.recipe.gap` 等字段，禁止再写硬编码数值。

---

## 19. 调色板库

### 19.1 内置调色板（共 12 套）

| 名称 | 适用场景 | primary | secondary | accent | light | bg |
|---|---|---|---|---|---|---|
| `business-blue` | 年报、合规、咨询 | 153B6B | 294E7A | F2994A | D9E6F2 | F6F9FC |
| `project-status` | 项目进展、迭代汇报 | 1E2A5A | 3451A3 | 4C9AFF | EAF1FF | F8FAFF |
| `data-story` | 数据洞察、行业分析 | 0F172A | 1D4ED8 | 06B6D4 | DBF5F9 | FFFFFF |
| `tech-night` | 科技发布、AI 产品 | 07111F | 0EA5E9 | 22D3EE | CFFAFE | 07111F |
| `minimal` | 极简咨询、品牌叙事 | 111827 | 6B7280 | 9CA3AF | F3F4F6 | FFFFFF |
| `patriotic` | 党建、政策宣讲、国防 | 9F1239 | B45309 | F59E0B | FEF3C7 | FFF7ED |
| `nature-eco` | ESG、环保、农业 | 344E41 | 588157 | A3B18A | DAD7CD | FEFAE0 |
| `vintage-academic` | 学术、博物、历史 | 780000 | 003049 | C1121F | FDF0D5 | FDF0D5 |
| `craft-warm` | 手作、咖啡、传统文化 | 7F5539 | A68A64 | 656D4A | EDE0D4 | FDF6EC |
| `coastal-coral` | 旅游、夏季活动、消费 | 0081A7 | 00AFB9 | F07167 | FED9B7 | FDFCDC |
| `luxury-purple` | 珠宝、酒店、高端咨询 | 22223B | 4A4E69 | 9A8C98 | C9ADA7 | F2E9E4 |
| `vibrant-orange` | 活动、儿童教育、快消 | FF9F1C | FFBF69 | 2EC4B6 | CBF3F0 | FFFFFF |

### 19.2 选择策略

- LLM 可显式传 `theme="<palette name>"`。
- 未显式指定时，`_infer_palette(title, audience, keywords)` 在用户输入文本里匹配关键词（"年报/合规" → `business-blue`，"环保/碳/绿色" → `nature-eco`，"科技/AI/数字" → `tech-night`，"学术/历史" → `vintage-academic`，等等），命中即用。
- 兜底：`business-blue`。

### 19.3 与 style recipe 的解耦

palette 决定颜色，recipe 决定圆角/间距。`tools.py` 不再把"风格语义"硬绑到 palette 里，调用者可以自由组合 `theme="tech-night" + style_recipe="rounded"`。

---

## 20. Freeform JS 页型（阶段 B）

### 20.1 数据契约

```json
{
  "type": "freeform",
  "title": "可选，仅供 QA 与目录推断使用",
  "body_js": "// pptxgenjs 调用片段，可访问 slide / pres / theme 三个变量\nslide.addText(...);\nslide.addShape(...);"
}
```

### 20.2 注入模板

`tools.py` 把 `body_js` 嵌入到固定脚手架里：

```javascript
const pptxgen = require("pptxgenjs");

const slideConfig = { type: "freeform", index: __INDEX__, title: __TITLE__ };

function createSlide(pres, theme) {
  const slide = pres.addSlide();
  slide.background = { color: theme.bg };
  // === LLM provided body_js BEGIN ===
  __BODY_JS__
  // === LLM provided body_js END ===
  // 强制注入页码徽章
  __PAGE_BADGE__
  return slide;
}

module.exports = { createSlide, slideConfig };
```

### 20.3 安全检查（白名单 + 黑名单）

`_validate_freeform_js(body_js)` 串联以下检查，任一项命中即拒绝：

- **黑名单**：`require\(`、`import\s+`、`process\.`、`child_process`、`fs\.`、`net\.`、`http\.`、`eval\(`、`Function\(`、`globalThis`、`__proto__`、`while\s*\(\s*true\s*\)`、`for\s*\(\s*;;\s*\)`。
- **白名单**：`body_js` 必须至少出现一次 `slide.addText(` 或 `slide.addShape(` 或 `slide.addImage(` 或 `slide.addChart(`。
- **长度**：`body_js` ≤ 8000 字符。
- **括号配平**：`{ } ( ) [ ]` 必须配平。

### 20.4 编译失败回退

`freeform` 页编译失败时，`tools.py` 应保留原始 `body_js` 到 `analysis/freeform-<slide-index>.js`，并把该页降级渲染为 `bullet` 兜底页（标题 + 提示语 "本页因脚本异常已降级展示"），不阻塞整份 deck 的产出。

### 20.5 文档支撑

把 MiniMax 的 `slide-types.md` / `design-system.md` / `pptxgenjs.md` 的核心内容按本设计补齐到 `references/` 下，作为 LLM 写 `body_js` 时的设计依据。语言：中文业务表达。

---

## 21. 多样性 QA 校验

### 21.1 检查项

`_qa_layout_diversity(slides)` 在原 QA 流程之后追加执行，输出 `warnings: list[str]`：

1. **layout 占比检查**：任一 `(type, layout)` 在 deck 内占比 > 50% → `LAYOUT_MONOTONY_RATIO`。
2. **相邻重复检查**：连续 3 页 `(type, layout)` 完全相同 → `LAYOUT_MONOTONY_ADJACENT`。
3. **变体一致性检查**：cover / section 变体在 deck 内不一致（除非显式覆盖）→ `VARIANT_INCONSISTENT`。
4. **freeform 比例检查**：`freeform` 页数占比 > 60% → `FREEFORM_OVERUSE`（提示用户考虑用结构化 layout）。

### 21.2 行为

多样性 QA 仅产生 `warnings`，不阻塞编译。返回结构：

```json
{
  "code": "OK",
  "output_path": "...",
  "warnings": [
    {"code": "LAYOUT_MONOTONY_RATIO", "layout": "content:bullet", "ratio": 0.62}
  ]
}
```

### 21.3 编译前自动轮换

为了在 warnings 出现前先尝试自洽，`_normalize_slides` 在生成 layout 之后追加一步 `_rotate_layouts(slides)`：连续相同 `(type, layout)` 的第二、第三页，自动尝试切换为同语义的备选 layout（例如连续 `bullet` → 第二页改 `icon-rows`、第三页改 `quote-pull`）。仅当备选不可用时才让 warning 出现。

---

## 22. 参数变更汇总

`operate_pptx` 新增/调整参数：

| 参数 | 类型 | 用途 |
|---|---|---|
| `style_recipe` | `"sharp" \| "soft" \| "rounded" \| "pill" \| None` | 圆角与间距风格，未传则按 theme 默认推断 |
| `cover_variant` | `str \| None` | 显式指定封面变体，否则按 theme 默认 |
| `section_variant` | `str \| None` | 显式指定章节分隔页变体 |
| `palette` | `str \| None` | 调色板名（与原 `theme` 字段并存，优先级高于 `theme`） |

`slides[]` 元素新增字段：`quote / steps / timeline / comparison / callout / image_layout`，以及 `cards[].icon`。新增页型：`freeform`（含 `body_js`）。

向后兼容性不在考虑范围（项目尚未发布），现有 5 种 layout 字符串保留，行为不变。

---

## 23. 测试策略补充

在原有 `12.1 / 12.2 / 12.3` 基础上追加：

### 23.1 多样性回归

- **15 种 layout 各 1 个最小用例**：每种 layout 单页生成，验证 JS 编译通过 + markitdown 可抽出文字 + 页码徽章存在。
- **变体回归**：cover × 3、toc × 3、section × 3、summary × 3 共 12 个独立用例。
- **style recipe 矩阵**：`(business-blue, soft)` / `(tech-night, rounded)` / `(data-story, sharp)` / `(luxury-purple, pill)` 4 个组合各生成一份 8 页 deck，人工肉眼校验观感差异。
- **轮换规则**：故意构造连续 5 页 `bullet` 输入，断言 `_rotate_layouts` 会替换为至少 3 种不同 layout。
- **多样性 QA**：构造连续 4 页相同 layout，断言 warnings 包含 `LAYOUT_MONOTONY_ADJACENT`。

### 23.2 Freeform 路径

- **白名单通过**：`body_js` 仅含 `slide.addText` + `slide.addShape`，编译成功，页码徽章自动注入。
- **黑名单拒绝**：`body_js` 含 `require("child_process")` / `process.exit(0)` / `eval(...)`，断言返回 `INVALID_INPUT` 且代码未被执行。
- **括号不配平拒绝**。
- **JS 运行期错误降级**：`body_js` 中故意 `slide.addText(undefined)`，断言整份 deck 仍输出，对应页降级为 bullet 提示页。

---

## 24. 阶段化结论

| 阶段 | 范围 | 预期收益 | 风险 |
|---|---|---|---|
| 阶段 A | 16 ~ 19、21、23.1 | 70% 多样性收益，兼容现有调用 | 渲染器从 5 → 15 个，需保证一致性与回归 |
| 阶段 B | 20、23.2 | 余下 30% 多样性 + 用户突发设计需求 | freeform JS 安全约束 + 编译失败降级是关键路径 |

阶段 A 完成即可发布；阶段 B 在 A 稳定后开启，不影响默认调用路径（不传 `freeform` 则行为完全等价）。

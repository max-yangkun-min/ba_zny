# PPT生成与编辑 skill 实现计划（评审稿）

## 1. 背景与目标

本次计划新增一个独立 skill：**`PPT生成与编辑`**。

目标不是修改仓库内置 `agent_env/skills` 示例，而是按照 **blade-agent 当前实际链接的技能源目录** 落地到：

`/home/ligui/workspace/skill_registry_data/daily/skills/`

当前该目录下已经存在版本化 skill（如 `Office文档生成`、`领铄发票报销`），因此新 skill 也应遵循同一套结构与发布方式。

本次先产出**预期实现计划**供审核，审核通过后再进入 requirements / design / tasks / implementation。

---

## 2. 已确认的现状

### 2.1 blade-agent 当前加载的 skill 来源

- `.env` 已配置：
  - `BLADE_SKILL_PATHS=/home/ligui/workspace/skill_registry_data/daily/skills`
- `SkillRegistry` 会从该目录扫描 skill，并在新 session 时快照到 `workspace/.agent/skills/`

### 2.2 当前已存在的 skill 结构

已链接 skill 采用如下结构：

```text
<skill_root>/
├── metadata.json
├── requirements.md
├── design.md
└── versions/
    └── <version>/
        ├── SKILL.md
        ├── tools.py
        └── ... 其他模板/资源文件
```

其中：

- `Office文档生成`：适合参考统一动作工具设计（`operate_pptx`）
- `领铄发票报销`：适合参考模板资源随版本目录打包的方式

### 2.3 外部参考实现（MiniMax）

参考仓库：

- `MiniMax-AI/skills` 主仓库
- `skills/pptx-generator/SKILL.md`

计划吸收其核心思路，但会按 blade-agent 当前 skill 运行时做适配：

1. **双主模式**
   - 从 0 生成 PPT
   - 基于现有 PPT / 内置模板编辑 PPT
2. **页型方法论**
   - cover / toc / section divider / content / summary
3. **模板优先**
   - 优先复用模板版式，不强制整份重排
4. **抽取 + 校验闭环**
   - 先分析模板结构，再编辑，再做文本级校验

---

## 3. 预期能力范围

### 模式 A：从 0 开始制作 PPT

用户给出主题、受众、用途、页数预期、内容素材后，skill 应支持：

1. 生成演示文稿大纲
2. 生成封面页、目录页、章节页、内容页、总结页
3. 应用统一主题（颜色、字体、间距、页码样式）
4. 输出可直接打开的 `.pptx`

### 模式 B：基于模板制作或编辑 PPT

支持两类来源：

1. **用户提供现有 PPT**
   - 提取模板结构
   - 识别可复用页面
   - 替换标题、正文、要点、备注等内容
   - 必要时追加新页
2. **技能自带内置模板**
   - 用户不提供 PPT 时，可从 skill 自带模板中选择
   - 至少首版提供 3 套模板（建议：商务汇报 / 项目进展 / 数据分析）

### 辅助能力

为保证可用性，建议同时提供：

- PPT 文本抽取 / 结构分析
- 模板列表查询
- 编辑结果校验（避免残留占位词、漏改页、空页）

---

## 4. 推荐 skill 目录结构

建议新建：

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
        └── templates/
            └── pptx/
                ├── 01_商务汇报模板.pptx
                ├── 02_项目进展模板.pptx
                └── 03_数据分析模板.pptx
```

说明：

- `metadata.json`：维护 `latest` / `release` / `versions`
- `requirements.md`、`design.md`：和当前 linked skill 保持一致
- `versions/1.0.0/`：首版技能实现
- `references/`：沉淀 MiniMax 方案里的“页型 / 设计系统 / 编辑规范 / QA”知识
- `templates/`：放 skill 自带模板，供模式 B 直接复用

---

## 5. 预期工具设计

建议采用 **“1 个主工具 + 2 个辅助工具”** 的最小可维护方案。

### 5.1 主工具：`operate_pptx`

统一入口，建议参数如下：

- `action`: `create | edit | apply_template`
- `output_path`
- `title`
- `slides`
- `source_path`
- `template_path`
- `template_name`
- `replacements`
- `edit_plan`
- `theme`
- `backup`

用途：

- `create`：从 0 创建 PPT
- `edit`：基于已有素材或模板线索生成更新版 PPT
- `apply_template`：基于内置模板或用户模板生成新 PPT

### 5.2 辅助工具：`inspect_ppt_template`

输入 `source_path`，输出：

- 页数
- 各页标题摘要
- 可复用页索引
- 疑似占位符 / 可替换文案
- 推荐的 `edit_plan` 草案

用途：

- 让 Agent 在真正编辑前先理解用户 PPT 的结构
- 降低“直接编辑导致版式错位”的概率

### 5.3 辅助工具：`list_ppt_templates`

输出技能内置模板清单，例如：

- `business`
- `project-status`
- `data-story`

用途：

- 当用户只说“帮我做个商务版 PPT”时，Agent 可先选模板再调用主工具

---

## 6. 实现策略（采用方案 B，并按 blade-agent 做适度简化）

### 6.1 总体原则

参考 MiniMax 的工作流与文档结构，但优先复用 blade-agent 当前可运行、可维护的 Python skill 方式。

### 6.2 推荐技术路线

#### 首版主路线：方案 B（先生成 `.js`，再编译成 `.pptx`）

- **创建**：先生成 `slides/slide-xx.js` 与 `slides/compile.js`
- **编译**：用 `node` + `pptxgenjs` 生成最终 `.pptx`
- **模板分析 / 文本抽取**：
  - 优先 `markitdown`（若环境可用）
  - 不可用时回退到 Python 自行抽取文本
- **工具层编排**：仍由 `tools.py` 驱动整个流程，负责：
  - 生成 slide js 文件
  - 生成 compile.js
  - 调用 node 编译
  - 组织模板分析结果
  - 输出最终产物路径与中间文件路径

理由：

1. 更贴近你要求的 MiniMax `pptx-generator` 实现方式
2. 便于把“每页一个模块”的结构沉淀为可复用中间产物
3. 后续更容易扩展页型、主题和模板样式
4. 仍可通过 Python 工具层接入 blade-agent 当前 skill 运行时

#### 允许的首版简化

为控制首版复杂度，方案 B 允许以下简化：

1. **不做完整 XML 深度编辑**
   - 首版不承诺对用户原始 PPT 做母版级原位修改
   - 更现实的做法是：先提取模板结构与样式线索，再生成新的 slide js 并重新编译出新 PPT
2. **模板编辑以“提取样式后重建”为主**
   - 用户提供 PPT 时，先分析页面结构、标题层级、常用配色、可复用页型
   - 再据此生成新的 slide js，而不是直接修改原始 XML
3. **首版不覆盖复杂对象**
   - 暂不承诺完整保留 SmartArt、复杂图表动画、母版特效、嵌入式媒体
4. **首版页型有限**
   - 先支持 `cover / toc / section / content / summary`
   - `content` 页先支持有限布局变体

增强版再考虑：

- XML 深度编辑
- 复杂模板复刻
- 原位删页 / 重排 / 复制 slide rels
- 更丰富的图表与组件库

---

## 7. 预期页面模型

为避免首版只会输出“标题 + bullets”的单调 PPT，建议在 `slides[]` 中显式支持页型：

- `cover`
- `toc`
- `section`
- `content`
- `summary`

并对 `content` 页至少支持以下布局变体：

- 单栏要点
- 双栏对比
- 三卡片信息
- 图文混排
- 数据结论页

这部分将直接借鉴 MiniMax `pptx-generator` 的 page type 思路，但改写为中文业务表达。

---

## 8. 分阶段实施计划

### 阶段 1：脚手架与文档

产出：

- `PPT生成与编辑/metadata.json`
- `requirements.md`
- `design.md`
- `versions/1.0.0/SKILL.md`
- `versions/1.0.0/tools.py`
- `references/` 占位文档

目标：

- 让 skill 能被 blade-agent 正确扫描与复制

### 阶段 2：从 0 创建能力

实现：

- `operate_pptx(action=create)`
- 生成 `slides/slide-xx.js`
- 生成 `slides/compile.js`
- 执行编译生成 `.pptx`
- 页型与主题系统
- 首版默认页码、标题、内容、总结页逻辑

目标：

- 完成模式 A 的最小闭环

### 阶段 3：模板分析与模板选择

实现：

- `inspect_ppt_template`
- `list_ppt_templates`
- 内置模板发现逻辑

目标：

- 为模式 B 提供前置分析能力

### 阶段 4：模板编辑与复用

实现：

- `operate_pptx(action=edit|apply_template)`
- 基于模板分析结果生成新的 slide js
- 标题 / 正文 / bullet / notes 替换
- 追加页面
- 重新 compile 生成新 PPT
- 备份输出

目标：

- 完成模式 B 的最小闭环（以“提取模板后重建”优先）

### 阶段 5：校验与打磨

实现：

- 残留占位词检查
- 空页 / 空标题检查
- 内置模板回归验证
- 用户模板回归验证

目标：

- 保证生成结果可交付，而不是“能打开但不可用”

---

## 9. 验收标准（计划版）

审核通过后，正式实现至少应满足：

1. blade-agent 新建 session 后能自动看到 `PPT生成与编辑` skill
2. 模式 A 可生成 `slides/slide-xx.js`、`slides/compile.js` 与最终 `.pptx`
3. 模式 B 可基于用户提供的 `.pptx` 提取模板线索并生成更新后的 `.pptx`
4. 模式 B 可在未提供用户 PPT 时，基于内置模板生成 1 份 `.pptx`
5. 编辑结果支持备份输出，不覆盖原文件
6. 生成结果不存在明显残留占位词或空白标题页

---

## 10. 建议审核点

请优先确认以下几点，确认后我再进入正式实现文档与代码阶段：

1. **skill 名称**
   - 是否使用 `PPT生成与编辑`
   - 还是改成更业务化的 `演示文稿生成与编辑`
2. **首版范围**
   - 是否接受首版采用 `slide js + compile.js` 主链路
   - 同时接受“模板提取后重建”，而非完整原位 XML 编辑
3. **内置模板数量**
   - 首版是否以 3 套模板为起点
4. **工具形态**
   - 是否接受 `operate_pptx + inspect_ppt_template + list_ppt_templates` 这套方案

---

## 11. 审核通过后的下一步

若本计划通过，下一步按以下顺序推进：

1. 在 `docs/specs/260428-ppt-skill/` 下补齐正式 `requirements.md`
2. 产出 `design.md`
3. 产出 `tasks.md`
4. 在 `/home/ligui/workspace/skill_registry_data/daily/skills/PPT生成与编辑/` 创建 skill 脚手架
5. 实现并验证首版功能

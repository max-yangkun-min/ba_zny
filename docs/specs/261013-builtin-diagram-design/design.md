# 内置 diagram-design 图表设计技能

## 目标

把上游 [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design)（MIT）作为 builtin skill 内置到 Blade，让智能体在沙盒里直接产出品牌级图表（架构、流程、时序、ER、组织、看板、路线图等 45 类），交付到右侧预览区。

解决的问题：内置技能缺少"把业务内容画成图"的能力，用户（财务、法务、市场、产品等非技术角色）大量需要各种图，现在只能让智能体即兴写 SVG，产出层次扁平、配色随意。

## 范围

- 新增 `builtin/skills/diagram-design/`，随 `builtin/skills` 只读 bind mount 进沙盒 `/root/.agents/skills/diagram-design`。
- 内容：`SKILL.md` + `references/`（63 个上游文件 + 新增 `visual-types.md`）+ `assets/`（214 个）+ `scripts/`（5 个）+ `VENDOR.md` + `LICENSE.txt`。
- 上游基线 commit `0a8ea20ae69b33a5edce6018eedd3a9d26e90c1c`（v2.6.91）。

## 关键技术约束

### 1. SKILL.md 必须在 Read 阈值内

内置 SKILL.md 加行号前缀后必须 < 20000 字符，否则智能体只拿到"请用 rg 查询"，技能实际不可用。上游 `SKILL.md` 含前缀约 33K，超阈值。

处理：重写入口到约 17.2K 字符，保留选型路由、语义模式、反模式、设计系统、连线规则、复杂度预算与产出前清单；45 类图的完整索引与语义模式表移入 `references/visual-types.md`（约 8.5K 字符，`SKILL.md` 无条件加载）。

### 2. 与上游的差异必须可追溯到 vendored 基线

上游文件默认逐字保留，便于按 pinned commit 整体同步。所有 Blade 侧改动集中在 `VENDOR.md` 的差异表里，包含：`SKILL.md`、`references/visual-types.md`（新增）、`references/profiles.md`、`references/onboarding.md`、7 个 `references/type-*.md`、`scripts/self_check.py`、`scripts/drawio_extract.py`。同步上游时逐个对照本表，否则会把已移除的停机询问或只读安装冲突带回。

### 3. 沙盒只读安装

安装目录 `mode: ro`，工作副本 `references/style-guide.md` 永远不可写。换肤/onboarding 一律走可写 profile 库 `~/.diagram-design/profiles/<slug>.md` + 项目 `.diagram-design` marker，不修改安装副本。`profiles.md` 顶部与 `onboarding.md` 相应步骤已按此覆盖。

### 4. 沙盒可用的工具

- 浏览器：`chrome`（`sandbox-browser` 技能），不是上游写的 `agent-browser`。
- 脚本：只有 `scripts/` 下 5 个（`self_check.py`、`export_svg.py`、`drawio_extract.py`、`mermaid_extract.py`、`excalidraw_extract.py`）。上游正文引用的 `verify-*.py` / `lint-*.py` / `build-*.py` / `test-*.py` 均未打包，`SKILL.md` 明确这些不存在，改用 `self_check.py` + §9 人工核对。
- 断网部署：不能引在线字体/CDN；上游默认引 Google Fonts，只有目标环境可联网时才保留。

### 5. 产品边界：不问非技术用户技术问题

类型、语义模式、尺寸预设、复杂度取舍、focal 焦点、profile slug 都是实现细节，由智能体自行推断并继续。只有业务本身有真实歧义（内容范围、受众、按流程还是按组织画、缺数据）才问，且只问业务问题。上游多处"halt and ask the user"按此改写。"每张图交三种变体"改为默认只交一个变体（极简浅色），其余按需。

### 6. 自包含 HTML 交付契约

技能要求产出单文件自包含 HTML（Blade 直接预览不保证相邻资源鉴权）。`self_check.py` 按 fail-closed 落实：

- **元素侧**：除导航链接 `<a>`/`<area>` 外，任何带引用属性的元素，非 fragment / 非 data: 引用一律拒绝。
- **属性侧**：按属性名判定（含 `background`/`lowsrc`/`dynsrc`/`srcset`/`imagesrcset` 等，并兜底任何名字含 `src`/`href`/`poster`/`background` 的属性），逐个校验 `srcset` 候选。
- **SMIL**：`<set>`/`<animate>` 等把 `attributeName` 指向引用属性或 CSS 资源属性（`fill`/`stroke`/`filter`/`mask`/…）时，校验 `to`/`from`/`by`/`values`，命中 CSS 资源属性时复用 CSS `url()` 检查。
- **其它**：`<meta http-equiv="refresh">`、非法 `viewBox`（缺数字/多余数字/非正宽高）报错。
- **不做**：`<path>` 几何、`transform` 栈、重叠/绘制顺序、文本字形越界（`<text>` 只按 `x`/`y` 锚点）。这些在 `SKILL.md` 明确标注为人工检查，不 overclaim；字体宽度按 `primitives-core.md` 的字符宽度预算人工把控。

## 不做什么

- 不改上游图表设计逻辑、设计 token 体系或 45 类定义。
- 不引入后端编排、服务端业务状态机或新 CLI 命令组。
- 不打包上游仓库根的 `verify-*.py`、插件清单、ADR、README、`docs/`、`commands/`、`prompts/`。
- 不本地分叉修复上游既有缺陷（`export_svg.py` at-rule、`mermaid_extract.py` 无向边、`self_check.py` 的 `<path>` 几何），统一记录在 #3522 跟踪。PNG 透明与 Playwright 启动那两条已在本目录按沙盒契约覆盖（见 VENDOR 差异表的 `export.md`）。

## 验证

- `builtin_source.iter_builtin_skill_dirs()` / `builtin_skill_metas()`：内置技能 11 → 12，`diagram-design` 正常解析，`skill_id=diagram-design`。
- SKILL.md 含行号前缀 17182 字符、`visual-types.md` 8530 字符，均 < 20000。
- `self_check.py` 对 `assets/*.html`（214 个）全量运行，仅既有的 `icons.html` / `index.html`（图库页）失败，无回归。
- 构造样例确认：相对/远程资源、`srcset` 远程或相对候选、`background`、`imagesrcset`、SMIL 改 `href` 或 `fill`/`filter` 指向外部 `url()`、`meta refresh`、非法 `viewBox` 均报错；data URI、`#fragment`、`<a href>` 导航、非引用属性动画通过。
- 所有正文相对链接与 45 条 `type-*.md` 链接逐一校验存在。
- `uv run pytest -q tests/test_skill_use_service.py tests/test_daemon_builtin_skills_prompt.py tests/test_daemon_builtin_provision.py` → 55 passed。
- `uv run ruff check builtin/skills/diagram-design/scripts/` → All checks passed。

## 相关

- 需求 issue：#3520
- 上游 vendored 缺陷跟踪：#3522

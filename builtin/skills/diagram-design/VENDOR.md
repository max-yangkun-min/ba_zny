# Vendored skill: diagram-design

本目录是上游 [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design) 的 `skills/diagram-design/`，以 **MIT** 许可内置到 Blade（见 `LICENSE.txt`）。

**基线：upstream commit `0a8ea20ae69b33a5edce6018eedd3a9d26e90c1c`（v2.6.91，2026-10-13）。** 同步上游前先用这个 SHA 对比，确认哪些文件真正未改（见下表）；`SKILL.md` 的 `metadata.source` 也记录同一 SHA。

## 维护策略

**上游文件默认逐字保留，便于按上游版本整体同步。** 只有 Blade 侧必需的原因才修改，且集中在下面列出的文件里。请勿为了修上游的局部缺陷在这里分叉——那会让后续每次同步都变成逐文件 rebase。

发现 `references/`、`assets/` 或未列出的脚本里有上游缺陷时，走上游修复或单独开 issue 跟踪；不要在本目录逐条打补丁。

## 与上游的差异

| 文件 | 差异 | 原因 |
|---|---|---|
| `SKILL.md` | 重写入口：正文压到 20000 字符阈值内，45 类图索引移入 `references/visual-types.md`；补断网部署字体/资源约束、`blade ui --html --preview` 预览交付、五个可用脚本说明、选型自行决定（不拿技术选项问非技术用户）、品牌定制走可写 profile 库（安装目录只读） | Blade 的 Read 阈值、交付约束与产品边界 |
| `references/visual-types.md` | 新增：从上游 `SKILL.md` §3 拆出的语义模式表与 45 类图索引 | 入口瘦身，保证阈值内可读 |
| `scripts/self_check.py` | 拒绝相对外部资源（黑名单 fail-closed：除导航链接 `<a>`/`<area>` 外，任何带引用属性的元素都拒绝；含逐个校验 `srcset` 候选）；`viewBox` 非法时报错而非静默跳过 | 落实 Blade「自包含 HTML」交付契约 |
| `scripts/drawio_extract.py` | 补 `NoReturn` 导入 | 仓库 pre-commit 对暂存的 Python 文件跑 ruff（F821） |
| `references/profiles.md` | 顶部加只读安装覆盖说明：沙盒里安装目录只读，忽略所有“写回/覆盖安装副本”的步骤，改用 profile 库 + marker | 沙盒 `mode: ro` 挂载 |
| `references/onboarding.md` | 浏览器改 `chrome`（上游写 `agent-browser`）；换肤改写 profile 库而非 `style-guide.md`；验证改用新生成的代表性图而非硬编码配色的 `assets/index.html`；纯白 paper 直接回退并说明 | 沙盒可用的浏览器命令与只读安装 |
| `references/type-data-flow.md` | “零个或 >1 个 focal 就停下问用户”改为自行推断焦点并继续 | 不拿技术细节打断非技术用户 |
| `references/type-dp-integration.md` | 同上 | 同上 |
| `references/type-dp-security-matrix.md` | 同上（自相矛盾的零 focal 规则改为直接继续） | 同上 |
| `references/type-high-level.md` | 缺失配对改为自行处理并注明，不再停机询问 | 同上 |
| `references/type-medallion.md` | 同上（零/多 focal 改为自行推断） | 同上 |
| `references/type-polar.md` | 缺失值改为省略并注明，不再停机询问 | 同上 |
| `references/type-process.md` | 同上（零/多 focal 改为自行推断） | 同上 |
| `references/export.md` | PNG 导出改走 `chrome screenshot --fresh`（禁私有 Playwright 启动），并说明模板自带不透明底色、透明 PNG 需先隐去底图；停掉无条件的「总是透明」承诺 | 沙盒浏览器可见性契约与真实渲染行为 |

其余 `references/*.md`（除上表列出的）、`assets/*.html`、`scripts/{export_svg,mermaid_extract,excalidraw_extract}.py` 与上游逐字一致。

> 同步上游时必须逐个对照上表：漏掉任何一个 `type-*.md` 或 `profiles.md` / `onboarding.md` 的改动，都会把已移除的停机询问或只读安装冲突悄悄带回来。

## 安装形态与原子的集成约束

- **安装目录在沙盒里是只读挂载**（`/root/.agents/skills/diagram-design`，`mode: ro`）。所以 `SKILL.md` 里任何“写回 `style-guide.md`”的换肤/onboarding 流程都改走可写 profile 库 `~/.diagram-design/profiles/` + 项目 `.diagram-design` marker，不修改安装副本。
- **只打包 `scripts/` 下五个脚本**（`self_check.py`、`export_svg.py`、`drawio_extract.py`、`mermaid_extract.py`、`excalidraw_extract.py`）。上游正文引用的 `verify-*.py` / `lint-*.py` / `build-*.py` / `test-*.py` 均未打包，`SKILL.md` 已明确这些在沙盒不存在，改用 `self_check.py` 与 §9 人工核对。

## 已知上游限制（不在本目录修）

- `self_check.py` 不解析 `<path>` 几何、不展开 `transform`；完整几何校验在上游仓库根的 `verify-geometry.py`，未随技能打包。path 密集的图按 `SKILL.md` §9 清单人工核对。
- `export_svg.py` 提取嵌套 CSS 规则时会丢弃 at-rule 条件（如 `@media print`）。
- `mermaid_extract.py` 未把 `undirected` 边按两端计入入口/终端。
- `references/export.md` 承诺透明 PNG，但 `assets/template.html` 有整幅不透明底色 `<rect>`，`omit_background=True` 不会使其透明。

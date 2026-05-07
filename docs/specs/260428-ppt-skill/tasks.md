# 实施计划

## 阶段 0：首版基线（已交付）

> 这部分对应 `versions/1.0.0/` 当前已实现的 `tools.py`、3 套内置模板、5 种 content 布局、6 套主题。后续阶段在此基础上增量演进。

- [x] 1. 搭建 skill 文档与版本骨架（`metadata.json`、`requirements.md`、`design.md`、`versions/1.0.0/`）
- [x] 2. 编写 `versions/1.0.0/SKILL.md`，说明两种模式与首版边界
- [x] 3. 实现 `list_ppt_templates`
- [x] 4. 实现 `inspect_ppt_template`
- [x] 5. 实现 slide spec 规范化（`cover / toc / section / content / summary`）
- [x] 6. 实现 slide JS 生成器（首版 5 种 content 布局）
- [x] 7. 实现 `compile.js` 生成器
- [x] 8. 实现 Node 编译链路与依赖检查
- [x] 9. 实现 `operate_pptx(action="create")`
- [x] 10. 实现 `operate_pptx(action="apply_template")`
- [x] 11. 实现 `operate_pptx(action="edit")`
- [x] 12. 实现 QA 校验（占位词、空标题、空内容）
- [x] 13. 补充 references（`slide-types`、`design-system`、`editing-guide`、`qa-checklist`）
- [x] 14. 准备 3 套内置模板（极简风 / 爱国风 / 科技风）
- [x] 15. 编写 create / apply_template / edit / inspect / list 的回归测试

---

## 阶段 A：扩容 + 规则层（针对"从 0 生成"版式多样性）

目标：保持现有 Python 渲染骨架不动，把版式池、style recipe、调色板库、变体策略、轮换规则、多样性 QA 一次性补齐。预计覆盖 70% 多样性收益。

- [ ] A1. 扩展 slide 数据模型字段
  - 在 `_normalize_slide` 增加 `quote / steps / timeline / comparison / callout / image_layout` 与 `cards[].icon`
  - 增补对应 `_coerce_*` 校验函数与上限常量
  - _需求：9.1_

- [ ] A2. 实现 `_LAYOUT_RENDERERS` 注册表与拆分
  - 把 5 种现有 layout 的渲染逻辑提取为独立 `_render_<layout>(spec, theme, recipe)` 函数
  - 在 `tools.py` 顶部新增 `_LAYOUT_RENDERERS: dict[str, Callable]` 分发表
  - 主流程改为按 layout 查表分发，禁止再出现长 if/elif 链
  - 单文件超 1500 行时拆到 `_layout_renderers.py` 辅助模块
  - _需求：9.1、CLAUDE.md 单文件行数限制_

- [ ] A3. 实现 10 种新 layout 渲染器
  - `icon-rows` / `stat-hero` / `timeline` / `quote-pull` / `grid-2x2`
  - `half-bleed-image` / `progress-rings` / `comparison-matrix` / `sidebar-callout` / `big-quote`
  - 每种渲染器统一引用 `theme.recipe.radius / padding / gap`，禁止硬编码尺寸
  - _需求：9.1_

- [ ] A4. 实现 `_infer_layout(slide)` 自动推断
  - 按设计文档 16.4 的 15 步匹配规则
  - 写最小单测覆盖每条规则
  - _需求：9.1_

- [ ] A5. 实现 cover / toc / section / summary 变体
  - 每种页型 3 个变体，对应渲染函数 `_render_<type>_<variant>`
  - 实现 `_choose_variants(theme, recipe, slide_count)` 抽签策略
  - cover / section 变体在同 deck 内保持一致
  - _需求：9.2_

- [ ] A6. 实现 Style Recipe 层
  - 定义 `_RECIPES: dict[str, dict]` 数值表（sharp / soft / rounded / pill）
  - `compile.js` 生成器把 `recipe` 节点注入 theme 对象
  - 所有 layout 渲染器读取 `theme.recipe.*`，移除现有硬编码圆角与间距
  - 默认推断：`_default_recipe(theme_name)`
  - _需求：9.3_

- [ ] A7. 调色板库扩展
  - 新增 12 套带使用场景说明的 palette
  - 实现 `_infer_palette(title, audience, keywords)` 关键词匹配
  - `operate_pptx` 新增 `palette` 参数，优先级高于 `theme`
  - _需求：9.4_

- [ ] A8. 编译前轮换 `_rotate_layouts(slides)`
  - 检测连续 `(type, layout)` 重复，第 2、3 页自动切换同语义备选
  - 备选映射表写在常量里，便于扩展
  - _需求：9.6、设计 21.3_

- [ ] A9. 多样性 QA
  - 实现 `_qa_layout_diversity(slides)`，输出 `warnings: list[dict]`
  - 检查项：占比 > 50%、连续 3 页相同、变体不一致
  - 接入主返回结构的 `warnings` 字段
  - _需求：9.6_

- [ ] A10. References 中文版补齐
  - 把 MiniMax `slide-types.md / design-system.md` 的关键内容按本设计补齐到 `versions/1.0.0/references/`
  - 补充 `layout-pool.md`（15 种 layout 的视觉示意 + 触发条件）
  - 补充 `style-recipe.md`（4 套 recipe 数值规范）
  - 补充 `palette-library.md`（12 套 palette + 适用场景）
  - 全部使用中文业务表达
  - _需求：9.1 ~ 9.4_

- [ ] A11. SKILL.md 同步更新
  - 把 `content.layout` 列表从 5 → 15
  - 新增 `style_recipe / palette / cover_variant / section_variant` 参数说明
  - 给出 3 个新 layout 的最小调用示例（stat-hero / timeline / icon-rows）
  - _需求：9.1 ~ 9.4_

- [ ] A12. 多样性回归测试
  - 15 种 layout 各 1 个最小用例（验证编译通过 + markitdown 抽文成功 + 页码徽章存在）
  - 4 套 recipe × 4 套 palette 矩阵的 8 页 deck 各 1 份（人工肉眼审查）
  - `_rotate_layouts` 单测：构造 5 连 bullet，断言至少出 3 种 layout
  - `_qa_layout_diversity` 单测：构造 4 连相同 layout，断言 warnings 命中
  - _需求：9.1 ~ 9.6、设计 23.1_

---

## 阶段 B：Freeform JS 路径（覆盖突发设计需求）

目标：在 A 稳定后开启，让 LLM 在需要更自由设计时直接写 pptxgenjs 片段，由 `tools.py` 安全注入到标准 slide 模板。

- [ ] B1. 数据契约与规范化
  - `_normalize_slide` 支持 `type="freeform"`，必填字段 `body_js`
  - 长度上限、必填校验、`title` 可选
  - _需求：9.5_

- [ ] B2. 安全检查 `_validate_freeform_js(body_js)`
  - 黑名单正则（require / import / process / fs / child_process / eval / Function / 死循环等）
  - 白名单：必须出现 `slide.addText` / `slide.addShape` / `slide.addImage` / `slide.addChart` 之一
  - 括号配平校验
  - 长度 ≤ 8000 字符
  - 命中黑名单 → 返回 `INVALID_INPUT`，明确指出违规项
  - _需求：9.5_

- [ ] B3. Freeform 渲染器
  - `_render_freeform(spec, theme, recipe, index)` 把 `body_js` 嵌入到固定脚手架（pres / slide / theme 三个变量 + 强制页码徽章注入）
  - 与现有 layout 走同一渲染分发路径
  - _需求：9.5_

- [ ] B4. 编译失败降级
  - Node 编译时单独捕获 `freeform` 页错误
  - 失败时把原始 `body_js` 写入 `analysis/freeform-<index>.js`
  - 该页降级为 bullet 兜底页（标题 + 提示语）
  - 整份 deck 不阻塞，结果 `warnings` 标注降级
  - _需求：9.5_

- [ ] B5. Freeform References
  - 新增 `references/freeform-guide.md`：调用契约、可用变量、页码徽章规则、常见 pptxgenjs 用法、安全约束
  - 列出 4–5 个示例片段（stat 大字 + 装饰圆、地图叠加、SVG 进度条、引言全屏等）
  - _需求：9.5_

- [ ] B6. SKILL.md 同步
  - 在调用顺序里说明何时使用 `freeform`（设计要求超出 15 种 layout 时）
  - 给出 1 个最小可运行示例
  - 明确"`freeform` 占比建议 ≤ 30%"
  - _需求：9.5_

- [ ] B7. Freeform 路径测试
  - 白名单通过、黑名单拒绝、括号不配平拒绝
  - 编译期错误降级链路
  - `freeform` 页与其他 layout 混排时 QA 与多样性检查仍正常
  - _需求：9.5、9.6、设计 23.2_

---

## 验收口径

- 阶段 A 完成即可发布更新版 skill；调用方不传新参数时，行为应与基线一致（不破坏老的 5 种 layout 输入）。
- 阶段 B 完成后，`freeform` 页型作为高级用法在 SKILL.md 中提供，但默认推断不会自动产出 freeform 页。
- 任意阶段完成时，`uv run pytest` 与 PPT 生成回归用例必须全部通过；新增 layout / 变体 / recipe 必须有对应回归测试。

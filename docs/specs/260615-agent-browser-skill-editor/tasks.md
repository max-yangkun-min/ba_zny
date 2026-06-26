# 实施计划

- [x] 1. 更新 Blade CLI 内置 skill 的浏览器决策指南
  - 在 `core/builtin_skills/builtin/blade-cli/SKILL.md` 中补充通用 `blade browser` 使用原则
  - 明确触发条件：用户要求控制浏览器、打开网页操作、在已登录网页中填/点/查
  - 描述 `status → open/用户指派页面 → read/screenshot → 页面操作 → 重新感知 → 正式动作前确认 → 结果确认` 的通用闭环
  - 移除 Skill Editor 专项流程，具体产品流程交给对应产品指南
  - 强调用户要求页面工作流时，不能只通过文件系统写临时文件后宣布完成
  - 强调发布、覆盖、删除等正式动作前必须获得用户确认
  - _需求：1, 2, 4, 5, 6, 8_

- [x] 2. 更新 browser-control 内置 skill 的复杂页面操作指南
  - 在 `core/builtin_skills/builtin/browser-control/SKILL.md` 中新增目标页面隔离策略
  - 补充复杂页面策略：弹窗优先、标签页切换后重新读取、ref 失效后重新 read、重复点击前确认状态
  - 明确多输入框选择依赖可访问名称、附近标题、上下文和当前问题
  - 明确和网页内 Agent 或多轮表单对话时每轮只回答当前最新问题，不按预设脚本乱填
  - 补充 `read --filter interactive`、`read --filter all --max-chars N` 和 `screenshot` 的选择建议
  - _需求：1, 2, 4, 5, 7, 9_

- [x] 3. 更新 Skill Editor guide 的测试与发布要求
  - 在 `host/src/blade_agent/host/solutions/builtin/skill_editor/skills/skill_editor_guide/SKILL.md` 中补充测试闭环要求
  - 明确创建或修改技能后应切换到 `SKILL 测试` 并使用代表性样例验证
  - 明确测试要验证输出要求，例如文件格式、产物路径或失败补救说明
  - 明确发布前确认组织和发布动作，发布后汇报技能名称、用途、测试结果和发布状态
  - _需求：3, 4, 5, 8, 9_

- [x] 4. 增强 CLI 浏览器命令的错误语义
  - 在 `cli/internal/cmd/browser.go` 的 `browserCommandResp` 中增加可选 `Code` 字段
  - 为 `extension_offline`、`no_bound_tab`、`stopped_by_user`、`tab_closed`、`binding_changed`、`command_timeout`、`element_not_found` 增加可恢复建议
  - 保持未返回 `code` 时的旧错误输出兼容
  - 更新 `cli/internal/cmd/browser_test.go` 覆盖错误建议渲染
  - _需求：1, 4, 5, 7, 9_

- [x] 5. 增强 CLI `blade browser read` 的结构化页面摘要渲染
  - 在 `cli/internal/cmd/browser.go` 中让 `renderBrowserRead` 兼容 `url`、`title`、`summary`、`truncated`、`hint` 等字段
  - 输出页面标题、地址、弹窗/iframe/交互元素数量等简短摘要
  - 保留旧版 `pageContent` 单字段结果的渲染行为
  - 更新 `cli/internal/cmd/browser_test.go` 覆盖新旧两种 read 响应
  - _需求：2, 7, 9_

- [x] 6. 增强 server 浏览器错误响应的结构化信息
  - 检查 `server/src/blade_agent/server/browser/routes.py` 中 `BrowserChannelError` 的 HTTP 响应格式
  - 在不破坏现有客户端的前提下返回稳定 `code` 和 `message`
  - 如 CLI client 暂不能直接解析结构化 detail，保留可读错误文本作为兜底
  - 补充或更新 server 测试，覆盖错误体包含 `code`
  - _需求：1, 4, 5, 7, 9_

- [x] 7. 增强浏览器插件 read 数据来源
  - 检查 `browser-extension/` 中 `read` / accessibility tree 生成逻辑
  - 为 `read` 结果补充页面 `url`、`title`、当前焦点区域、交互元素数量、弹窗/iframe/tablist 等摘要信息
  - 为可交互元素尽可能补充 role、可见文本、可访问名称、disabled、expanded、selected、附近 label
  - 截断时优先保留可交互元素，并返回 `truncated` 与操作建议
  - _需求：2, 7, 9_

- [x] 8. 增强 Skill Editor 关键控件的可访问性标注
  - 在 `web/apps/web/src/pages/SkillCreatorPage.tsx` 中检查发布按钮、技能定义标签、SKILL 测试标签、组织选择、确认发布按钮
  - 必要时补充 `aria-label` 或更稳定的可见文本
  - 保持现有页面布局和业务文案，不新增绕过用户确认的自动化入口
  - _需求：2, 4, 5, 7_

- [x] 9. 补充自动化测试与静态检查
  - 运行或补充 `cd cli && make test`
  - 如修改 server，运行相关 `uv run pytest` 用例
  - 如修改 web，运行 `cd web && pnpm typecheck` 和 `cd web && pnpm lint`
  - 记录无法运行的测试及原因
  - 已通过 WSL Go 1.25.0 执行 `cd cli && go test ./...`
  - _需求：7, 9_

- [ ] 10. 执行简历 PDF 技能端到端手工验收
  - 启动后端和前端，确认用户浏览器可访问 `http://localhost:5927`
  - 确认浏览器插件在线并可被当前会话使用
  - 让 Agent 通过 `blade browser` 打开或导航到 Blade Web 页面
  - 在 Skill Editor 中创建“简历生成助手”类技能，技能要求引导用户补充简历信息并产出 PDF
  - 在 `SKILL 测试` 中使用设计文档中的样例简历信息测试
  - 确认测试结果包含 PDF 产物，或明确记录 PDF 生成能力受环境限制但技能已给出 PDF 输出要求和失败补救
  - 发布前向用户确认，确认后完成发布并记录返回的 `skill_id` 或页面成功状态
  - _需求：1, 2, 3, 4, 5, 8, 9_

- [x] 11. 更新验收记录与提交信息建议
  - 在当前 spec 目录下补充必要的验收记录或测试说明
  - 总结改动范围、已跑测试、未覆盖风险
  - 按仓库规范生成提交信息文本，不执行 git commit
  - _需求：9_

- [x] 12. 调研选择控件问题并合并到本 spec
  - 阅读定时任务表单，确认周期、日期、时间均为原生 `<select>`
  - 阅读 Skill Editor / Skill Test，确认聊天输入框已有业务语义，发布组织为原生 `<select>`
  - 判断通用能力缺口是 `select` 动作和读取语义，而不是页面专用逻辑
  - 删除临时新建的独立 spec 目录，后续沿用本目录
  - _需求：10, 11, 12_

- [x] 13. 增加 CLI 的 `browser select` 命令
  - 在 `cli/internal/cmd/browser.go` 注册 `select` 子命令
  - 支持 `--ref`、`--option`、`--value`、`--index`
  - 校验 `--option` / `--value` / `--index` 必须且只能提供一个
  - 增加 `option_not_found`、`not_selectable` 的恢复建议
  - _需求：10_

- [x] 14. 实现插件原生 `<select>` 选择能力
  - 在 `browser-extension/background.js` 增加 `executeSelect`
  - 支持普通 ref 和 iframe ref
  - 实现文本、value、index 匹配
  - 成功后派发 `input` 和 `change` 事件
  - 失败时返回结构化候选摘要
  - _需求：10_

- [x] 15. 实现插件自绘选择控件兜底
  - 识别 combobox/listbox/button 等选择控件特征
  - 点击触发器并等待候选弹层
  - 优先按 `aria-controls` / `aria-owns` 查找候选
  - 兜底查找常见可见 option 节点
  - 选择失败返回 `option_not_found` 或 `not_selectable`
  - _需求：10_

- [x] 16. 增强 `read` 中的选择控件语义
  - 增强 label 获取逻辑，支持包裹 label 和更稳定的上下文
  - 为 select 行输出当前值、实际 value、选项数量
  - 保留 option 的 selected、disabled、value 信息
  - _需求：11_

- [x] 17. 补强前端通用可访问语义
  - 给定时任务弹窗中的输入框、选择框、switch 增加业务 aria 名称
  - 确保 SchedulePicker 多个选择框名称互不混淆
  - 不加入任何页面专用浏览器控制逻辑
  - _需求：12_

- [x] 18. 更新内置浏览器控制指南
  - 在 `browser-control` skill 中加入 `blade browser select` 命令说明
  - 补充选择控件推荐流程：read → select → read 验证
  - 补充失败恢复：选项不存在时查看候选、改用 value/index
  - _需求：10, 11_

- [x] 19. 增加和更新自动化测试
  - CLI 单测覆盖 `select` 参数、请求体和错误提示
  - 插件 JS 通过 `node --check`
  - Web TypeScript 通过 `pnpm typecheck`
  - 已通过 `cd cli && /usr/local/go/bin/go test ./...`（WSL）
  - 已通过 `node --check browser-extension/background.js`
  - 已通过 `node --check browser-extension/accessibility-tree.js`
  - 已通过 `cd web && pnpm typecheck`
  - _需求：10, 11, 12_

- [ ] 20. 手工验收两个代表流程
  - 定时任务：创建任务并选择周期/时间
  - Skill Editor：发布弹窗选择组织
  - 记录无法自动验证的环境前提或剩余风险
  - _需求：10, 11, 12_

- [x] 21. 增强 Skill Editor 指南中的多字段收集规范
  - 要求业务技能按信息分组定义字段清单、已收集字段和缺失字段
  - 要求问题文案明确当前分组和字段名，例如“基本信息：姓名、手机号、邮箱、所在城市”
  - 要求 skill 支持用户一次提供多个字段，并只追问缺失项
  - 要求字段未收齐时不得跳到其它阶段，例如项目经历或工作经历
  - _需求：13_

- [x] 22. 增强 Skill Test 测试指引
  - 当页面当前问题一次询问多个字段时，测试 Agent 应一次性提供完整样例
  - 将“只回答姓名导致基本信息未收齐”列为测试失败模式
  - 将“所在城市被误判成项目经历”等字段错位列为测试失败模式
  - 测试失败后应回到 Skill Editor 修正 skill 并重测
  - _需求：4, 13_

- [x] 23. 更新端到端验收样例
  - 将基本信息样例拆成姓名、手机号、邮箱、所在城市四个字段
  - 在验收记录中明确检查被测试 skill 是否正确解析并进入下一阶段
  - 记录多字段收集失败时的页面问题、测试回答和 skill 修正点
  - _需求：4, 9, 13_

- [x] 24. 评估并实现 `browser fill` 高层填写命令
  - 在 CLI 中新增 `fill --ref --text [--append]`
  - 插件侧复用现有复杂输入目标查找逻辑，默认清空并填写完整文本
  - 填写后读取目标当前值或文本摘要，验证文本已进入控件
  - 失败时返回 `not_fillable` / `not_text_input` 和恢复建议
  - _需求：14_

- [x] 25. 评估并实现 `browser choose` 高层选择命令
  - 支持 `choose --ref <option-ref>` 直接选择
  - 支持 `choose --option <文本>` 在当前可见选项中匹配
  - 支持 `choose --ref <container-ref> --option <文本>` 在局部容器中匹配
  - 覆盖 radio、checkbox、ARIA option、卡片按钮和常见 label 选项
  - 动作后验证 checked、selected、pressed 或可见状态变化
  - _需求：14_

- [x] 26. 增加 `browser read` 局部读取能力
  - CLI 增加 `read --iframe frame_<id>` 和 `read --ref <ref>` 参数
  - 插件支持只读取目标 iframe 或目标元素子树
  - 支持 `frame_<id>:ref_<n>` 形式聚焦读取 iframe 内元素
  - 保持未传参数时的全页面读取兼容行为
  - _需求：15_

- [x] 27. 更新浏览器控制文档中的高层动作推荐顺序
  - `fill` 用于可靠填写文本，优先于需要验证的 `type --clear`
  - `select` 用于下拉框/组合框
  - `choose` 用于单选、复选、卡片选项和网页内 Agent 的可见选项
  - `click/type/key` 保留为低层兜底动作
  - _需求：10, 14, 15_

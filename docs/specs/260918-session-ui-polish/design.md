> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 会话界面优化设计

基线：`73c373f4b`，独立 worktree，整体一个 PR，三个实现 commit。

## 状态文案

`derive_run_state` 将 created/running 且没有 live task 的会话归入 stale，因此采用“未在运行”，而不是误导用户理解为网络断线或运行必然失败。控制台列表、电脑卡片、筛选、继续执行失败提示统一调整；保持状态值、查询和执行语义不变。

## 内置技能的显示边界

Engine 从 builtin/skills 索引的 SkillMeta 使用 source_kind=container，其他本地、上传、商店技能不等于内置。列表、会话列表、详情及搜索结果增加 builtin 布尔元数据。Hub 搜索命中同名本地技能时同步来源元数据，避免名称命中另一条搜索链漏出内置条目。

Web 在展示层用同一 visibleSkills 判定，developer 展示全部，normal/lite 过滤 builtin。覆盖 useSkills 的浏览器和右面板、状态栏名称与数量、首页和会话 / 补全、快捷场景和智能体编辑技能搜索。原始查询缓存保留全量；切换视角不修改服务端资源或智能体能力。状态栏的数字和名称来自同一列表；读取失败时显示不可用，不回落到含内置的总数。

新增元数据只做内存字段映射，不增加 IO 或网络请求；现有 Python 列表/统计路径的同步 IO 本期不重构。路由无 response_model 变更，agent-client 生成 OpenAPI 类型无新增定义；agent-react 没有对应 Skill 状态栏；对话树及选择/禁用/错误处理迁入并导出共享 SessionBranchPicker，内置 Web 的 SessionDetail 只负责接口、缓存和输入框接线。SDK 宿主可嵌入该组件，README 提供 conversation 模式示例，公开 API 报告同步。#1671 的 SDK ChatView 默认回溯入口仍单独跟踪。

## 对话分支入口

HomeSessionItem（首页侧栏、分组会话）、通用 SessionListItem、软件工厂项目及草稿会话复用 SessionBranchesButton。操作浮在行右端，不占标题宽度；支持键盘聚焦。hover-row 操作条样式抽为宿主和扩展共用的 CSS，保留遮罩渐变，避免扩展缺失绝对定位/悬浮规则。只读会话不提供修改入口；工厂按 owner_user_id 限定自身会话。

点击后按需加载 Dialog，复用 SessionDetail 的 Git 风格检查点树与同一个 checkpoints 查询缓存，checkout 显式指定 conversation 模式，不在每行挂载时预取历史。弹窗覆盖加载、空、失败重试，明确切换和回溯只改对话、不修改/删除/恢复工作目录文件。旧输入框回溯入口同步边界说明。成功后刷新该会话历史、关闭弹窗并进入对应会话；执行中由实时流式信号禁用切换，未订阅会话由后端真实任务守卫检查。checkout 失败留在弹窗展示错误。

## 验证

- Engine 真实技能列表、会话列表、搜索的来源标记；保留非内置本地技能。
- 状态栏普通/开发者/精简视角切换，列表与数量一致；/ 补全空词、搜索和远程结果的过滤。
- 分支入口不触发外层导航，弹窗加载/空/失败、非当前会话 checkout、运行中禁用；浏览器检查 hover 与弹窗。
- 前端 typecheck、相关 Vitest、lint、生产构建与首屏检查；Python 定向 pytest/ruff。

本期不改变会话生命周期、断线恢复、Skill 加载/安装、工作目录和文件回滚语义，不重做 Git 图布局、不发版或部署。

## 已有验收证据

- Python 技能 API、会话控制台、Engine 相关回归：58 passed（pytest -n 4 --dist loadfile --timeout=30）。

- `pnpm test`：1154 passed，21 skipped（仓库已有跳过项），含新增定向用例。
- `pnpm typecheck`：workspace 全部通过，含浏览器扩展。
- `pnpm build`、`pnpm dist:check`：通过；dist 34.5 MB，首屏静态闭包 4.03 MB，无重库进入首屏。
- 变更文件按 `web/biome.json` 运行 Biome lint，通过；Python 变更 Ruff 通过。
- Chromium 真实组件 + 模拟 API 验证：打开前零 checkpoints 请求、hover 出现入口且标题宽度不变、弹窗分支树和文件边界提示、Escape 关闭、开发者/普通视角技能列表与数量同步切换，零 pageerror。
- 本机 BA 后端未启动；浏览器验证使用模拟接口，不宣称完成真实后端端到端联调。

- 审查修正后 SDK 与 Web 共享分支选择器；新增 SDK 3 项与未订阅运行会话 1 项回归，浏览器再次验证渐变遮罩，扩展 build 通过，公开 API/README 校验通过。

运行状态只用实时流式信号预先禁用；不使用可能残留 running 的持久化状态。未订阅会话的实际任务状态由 checkout 后端守卫检查，拒绝时弹窗显示原因，保留树供任务结束后重试。无需为悬浮入口新增后台轮询。

技能搜索通过 include_builtin 在服务端分配本地/Hub 配额之前过滤；Hub 候选额外预留内置数量，避免过滤后漏掉可见技能。默认 API 行为仍包含内置，普通/精简视角显式关闭。

技能编辑器会话复用原有 solution_id/template_id 资格规则，不显示通用分支入口；其文件恢复与线性历史继续由专用编辑器管理。

已保存场景、智能体的引用标签与提示也按全量技能目录中的 builtin 元数据过滤；显示派生值随模式切换更新，原始技能 ID 保留用于执行和保存。目录尚未返回时普通视角不展示引用，避免内置项闪现；目录之外的 Hub 引用保留。

Go/Python turns 定位一致性用例标记 process，与现有 Node/Python Context 用例一起在 CI 和 local_check.sh 的依赖齐全串行阶段显式执行，不覆盖快速门禁的 30 秒单测预算。

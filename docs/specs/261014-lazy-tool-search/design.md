# Lazy 工具搜索与执行

本期完整解决 #3570，沿用 PR #3573。基线 ec34d7959；参考 Codex CLI 95273b84fb、pi-mono 60ac3bcc3 的来源级说明和全局搜索。用户明确选择搜索返回 schema 后使用 lazy_tool_run，并追加要求精简 list/inspect、刷新和重复目录投影。

## 唯一调用链

Context 只提供来源名称、说明和本地配置状态。模型只见 lazy_tool_search(query, limit=8) 与 lazy_tool_run(tool, arguments, files?)。search 全局 BM25 搜索，返回完整标识、description 和 inputSchema；run 保留当前授权、参数校验、文件/evidence/Apps/UI 语义。删除 lazy_tool_list、lazy_tool_inspect，不提供旧入口别名。

Go Store.List 只读来源配置，不再生成工具名称或 schema；Context 和首次搜索共用该来源清单。首次 search 并发调用已有 Dispatcher.Inspect 发现各来源，任何发现失败使本次搜索报错。使用现有 errgroup，不维护并发批次、失败缓存或部分成功状态。platform 定义只在既有 sandbox 范围加入搜索。

每个执行器只缓存成功发现的目录，同一次执行的不同查询复用它。目录缓存随执行器释放；新执行、子执行器及运行恢复重新发现。不在连接池保存 schema，不存文件时间戳或 lazy refresh revision。来源或工具变更在下一次执行可见；run 始终读取最新准入和定义，发现不授予权限。根/子执行都从实际 tool list 排除直接加载的 eager 工具，保留其预算溢出能力。搜索过滤与 lazy run 共用同一 canonical ID → 直接函数名映射：eager 工具不可经 lazy run 调用，误用返回实际直接名称且不派发业务动作。工具曝光互斥，不以提示词偏好替代接口约定。

## Eager 边界

lazy-only 创建、配置更新和 REST refresh 只保存来源或刷新技能。有 eager/eager_tools 的来源保持既有发现、冻结目录、直接 tool list、优先顺序、容量和 REST refresh。SessionTools 是冻结目录唯一的模型消费路径，来源清单与 lazy 搜索不依赖该快照。连接池继续负责传输复用、身份/凭据隔离及关闭，不因 lazy 精简删除这些共享边界。

可选来源 description 同步两个 SDK；缺少说明时显示来源 ID。搜索与执行沿用普通工具文本结果及既有流式/历史投影，不新增事件或 Python 热路径 IO。

## 覆盖与验证

根/子模型入口；同执行复用与下一执行重建；发现失败不缓存；新来源/远端工具变化；实际 eager 排除及预算溢出；创建/配置/refresh 的 lazy/eager 混合；执行准入、文件/evidence/UI；SDK、PA、内置 Skill 和 CLI 指引。内置 SKILL 按真实编号输出字符数检查。

使用 Go race、真实本地 HTTP MCP、Python 定向测试、原生编译与 SDK/全 Web 类型检查；完成后在 PR/issue 记录当前 head 的验证证据。未连接生产 MCP 或真实 LLM，不把 fixture 验证称作召回效果验收。

本 PR 不动态加入 tool list，不改 eager，不扩展 daemon，不新增配置或历史迁移，不发版部署。

## 当前实现的本地证据

Go lazytools/sessionmcp/serverapi/tools race、server/projections 全包及相关 go vet 通过；真实 HTTP MCP 验证 eager 根/子请求、执行、预算溢出以及新执行发现远端变化。执行器测试验证同执行只发现一次、失败不缓存、下个执行重新发现。

Python session MCP/configuration/host sessions 为 77 passed、1 skipped，含 lazy-only REST refresh 不连接及 eager refresh CAS。Web 登录引导 4 项、整个 Web workspace typecheck、公共 API 与 SDK gen:types:check 通过。所有改动 SKILL 编号输出加 200 字符余量均低于 20000，最大 18536。

CLI 相关 root help/elite-design 测试通过。macOS 下 CLI 全包的 PocketBase Linux /proc 用例不适用；Linux CI 负责全量验证。不修改这些无关用例。

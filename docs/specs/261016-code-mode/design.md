# Code Mode 设计

> 本页为已关闭 PR #3674 的历史设计，import/HMAC 等约定已废止。当前实现以 [修订设计](design-revision.md) 为准；不能按本页判断新版完成。

基线：13e9eab43；完整交付目标为 #3660。

## 参考源码与选型

实际阅读 Codex 95273b84fbff 本地 code-mode-runtime 的 Cargo.toml、runtime/{mod,globals,callbacks,module_loader}.rs，以及 code-mode-protocol/{description,json_schema_types}.rs，和 pi-mono 6671c6047 的 validation.ts、agent-loop.ts、harness/execution/tools.ts、extensions 的注册接口。

借鉴 Codex 的独立执行生命周期、Promise 工具桥接、显式 text 输出与真实目录派生绑定。不照搬跨执行 store：本期每次程序都有新进程，变量随运行清除。Codex 的 V8 模块编译只证明 JavaScript 可执行，BA 额外使用 TypeScript createProgram/getPreEmitDiagnostics。

借鉴 pi 的工具查找、执行前 schema 校验和取消传播；该链路不是静态类型检查器，BA 两层检查均保留。

候选：Goja 无原生 TS 检查、需要自行维护事件循环且运行于 runner 会越过既有沙盒边界；嵌入 V8 需要 CGO/架构制品，仍需另配类型检查。选用沙盒已有 Node/V8 执行 ECMAScript 模块，Go 管理生命周期与权限桥接，TypeScript 5.9.3 做真实 strict 预检查及 ES2022 转译；随运行库交付 Node 24 类型声明，使标准文件 IO 无需 force 也能正常检查。运行库随 runner 镜像交付并经现有包传输准备到沙盒，不在运行时访问 npm。代表性负载数据写入 validation.md，选型不以微基准代替端到端验收。

官方契约：[TS Compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API)、[MCP 工具](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)、[Go MCP 传输](https://github.com/modelcontextprotocol/go-sdk/blob/main/docs/protocol.md)、[Goja](https://github.com/dop251/goja)。

## 所有权和数据流

- runner 的 Dispatcher 记录本次 BA 执行期间已发现的工具；同次 BA 执行里的后续 code_mode_run 可直接复用绑定。新的 BA 执行需重新搜索/绑定，程序变量不跨次保留。搜索及程序绑定来自同一份 lazytools.Tool，平台、插件、Skill 的 outputSchema 必须贯通目录。
- `code_mode_run` 仅 executing 模式提供。Go 启动一次沙盒 stdio 程序，输入代码及已发现工具契约；程序预检查通过后才发送工具调用。
- 使用已有沙盒 daemon 的 stdio 通道，不开放新端口或新增环境变量。抽出 ConnectSandboxMCP 的原始双向 JSON 行传输，共享包准备及断连清理。按当前 RunSpec 定位持久/临时沙盒。
- 工具名称由来源种类、来源名、工具名无碰撞编码生成，搜索返回 codeName 与 declaration；实际调用仍使用原始完整 ID。未知输出 schema 表达为 unknown。
- 编译目标 ES2022，strict/noEmitOnError；force 只忽略预检查阻断，语法不能执行仍是 compile_error。诊断附行列与相关声明。普通 JS 是 TS 的子集。
- 工具 Promise 经 Go 回调进入与 lazy_tool_run 共用的领域调用函数。插件/会话 MCP 仍经过 AdmitAndDispatch，提供单独的内部 code-run 响应，保留完整 structuredContent，避免 NormalizeResult 的模型文本预算截断。
- stdout 只用于协议；console 日志进 stderr。text 输出序列随父工具结果存储，调用摘要/证据附在同一个结果里，所有宿主复用已有流式及历史工具渲染，不新增 SDK 事件协议。
- 完整参数和响应在沙盒保存 JSON 审计产物；模型收到调用 ID、状态、耗时、产物路径与显式输出，避免重新把大数组塞进模型。保留部分失败之前的输出与已完成调用。

## Python、模块与大数据

不新增 Skill 清单格式：现有 mcp.json command/args/env 支持 `${SKILL_DIR}`/`${SESSION_DIR}`。依赖由包启动命令显式准备（例如包内 launch.py 用 venv/pip 准备后启动）；离线部署必须预装或随包交付缓存，平台不隐式联网安装。现有 Skill 仅有 mcp2cli 入口，不能假定已进入 lazy tool 目录。本期新增按需 `platform:code/attach_skill`，接受沙盒 Skill 绝对目录，读取现有 SKILL.md/mcp.json，启动包声明命令准备依赖并获取真实 schema，发布为同一 lazy 目录的 `skill:<目录名>-<路径摘要>` 来源。manifest 不增加字段。绑定发现的进程随后关闭；执行时首次调用重启，同一程序内复用，code_mode_run 完成或停止时关闭；新 BA 执行重新绑定。Skill 清单变化时要求重新绑定，SESSION_DIR 每次按当前 Workspace 展开。插件/会话 MCP 则继续使用现有共享 dispatcher 的空闲回收与授权链。

TS 可直接在程序定义函数，也可通过沙盒文件 URL 导入 Skill 的 JS/ESM 模块；带 TS 类型的本地 .mts 模块使用 Node 支持的可擦除类型语法（或先编译成 ESM），检查器解析同一目录的源码；Node 不支持直接执行的 TS 语法仍需预编译。不设跨次内存保存。大表用沙盒绝对文件路径传递，由 Python 读取，程序 text 只输出引用或摘要；访问边界与 Bash/现有 Skill MCP 相同。

## 取消与错误

Go context 贯穿进程与嵌套工具。运行结束或取消关闭独立 stdio 连接，daemon 负责杀进程组。区分 precheck_error、compile_error、runtime_error、tool_error 和 interrupted。工具错误 reject Promise，可由程序捕获；未捕获则运行异常。已完成外部动作不回滚，也不编造取消成功。

## 覆盖与验证

入口：搜索、普通 lazy run、Code Mode、平台、插件、Skill/会话 MCP；消费者：模型、持久化工具消息、内置 Web、扩展、嵌入 SDK。无需修改 Python 业务服务，不增加 event loop 负担。回归重点为零副作用预检查、输出字段传参、force 后真实参数校验、并发 Promise、异常及取消、完整结构化结果、显式输出隔离。真实沙盒验收单独记录环境及数据量，未运行的场景不标完成。Trade Advisor 尚未开发，其接入及真实行情验证属于后续应用工作，不作为本期验收前置。

## 已确定的限制

- 工具宿主调用串行执行，Promise.all 可用于收敛多个 Promise；协议读取独立进行，程序异常/结束仍能及时取消正在执行的工具。
- 每个程序最多 5 分钟，显式输出最多 64 KiB，每次 JSON 工具结果最多 3 MiB。更大数据走沙盒文件引用；TS 类型不承诺表达 JSON Schema 的数值/正则/唯一性等 refinements，真实参数校验仍由领域入口执行。递归或无法表达的 schema 部分保留 unknown。
- attach_skill 当前只接 stdio Skill；已有 HTTP 来源继续通过现有插件/会话 MCP 目录进入 Code Mode。不存在新的一套持久化工具注册表。
- 初始化、审计文件与 Skill 清单读写均走 execution.Environment；Python 业务服务不新增热路径同步 IO。取消无法确认时返回 stop_unconfirmed 并中断外层执行，不承诺已经回收。

实测证据与未完成的外部验收见 [validation.md](validation.md)。

## 入口能力与导入模块

工具桥接、text 和 artifact 通过入口 async 函数的显式参数提供，不放在进程全局；工具声明也只追加到入口模块，导入模块没有环境中的工具声明。模块继续在当前用户沙盒权限内运行，其文件/网络访问不作为新的隔离边界。

每次运行由 Go 生成独立随机桥接密钥，仅发送给私有加载器。加载器捕获原始协议/签名函数，对输出帧做 HMAC；Go 在解释 kind/tool/arguments 前验证签名。这样导入模块直接写 stdout 无法伪造平台调用，单次调用 ID 同时防止重复执行。签名密钥不进入模型、代码文件或审计产物。

# BA Code Mode 设计（按 #3660 最新约定修订）

需求核对时间：2026-10-16，issue 更新于 `2026-10-16T06:59:12Z`。旧 PR #3674 已关闭且未合并，其实现仅为参考；本地保留整合历史，但本轮验收重新执行。本期不开发 Trade Advisor。

## 源码参考与选型

本轮实际阅读本地 Codex `a62e98d18c6550e3bea152ed1b89d1e931dca961` 的 `code-mode-runtime/Cargo.toml`、`runtime/{mod,globals,callbacks,module_loader}.rs` 和 `code-mode-protocol/json_schema_types.rs`。其独立 V8 上下文、工具 Promise resolver、显式 text 输出和宿主生命周期值得复用；`module_loader::resolve_module` 明确拒绝导入。该执行链不等于完整 TS strict 类型检查，BA 额外调用官方 TypeScript `createProgram/getPreEmitDiagnostics`。

本轮实际阅读 pi `400d6905ce46ec46e79da8a7701b1b48850192df` 的 `ai/src/utils/validation.ts`、`agent/src/agent-loop.ts`、`agent/src/harness/execution/tools.ts`。参考真实工具查找、执行前参数校验、AbortSignal 传播和结果记录；不将运行时 schema 校验当成 TS 静态检查器。上述为本机实际版本，不冒称 issue 引用的其他提交。

Goja 需要独立提供 TS 检查和宿主 Promise 调度；也可以做成沙盒中的独立进程，但不能直接把用户程序搬入 runner。嵌入 V8 会新增原生构建依赖。当前选择 Go 管理生命周期，现有用户沙盒内的 Node/V8 执行程序，官方 TypeScript 负责 AST、严格预检查和转译。

本轮新增可复现的[隔离引擎对照](../../examples/code-mode/engine-benchmark/README.md)，不把 Goja 引入产品依赖。[dev16 原始结果](evidence/engine-benchmark-dev16.json)：相同 10,000 行、319,010 字节，经 JSON/Promise 桥接、筛选聚合，Goja 与 Node 均为 100 项、合计 9,900。五次测量的中位数分别约 88.83 ms 和 5.92 ms；Node 24.20 的编译器加载约 355.72 ms，三次 strict 检查加转译约 555.51/236.82/166.08 ms。VM 初始化与 Node 子进程总耗时分别列出，不能与单次计算直接比较；共享服务器调度会影响样本，不宣称普遍性能优势。该负载支持复用现有 Node/V8 和官方 TS 工具链的选择；真实 RPC、Python、审计与取消仍以 Docker 验收为准。

## 执行和能力绑定

搜索、声明和调用共用 `lazytools.Tool`。`ProgramPath` 根据真实 source ID 生成以下绑定，标点转义避免碰撞：

- 平台：`ba.platform.<来源域>.<工具>`，例如 `ba.platform.files.readFile`。
- Skill MCP：`ba.userSkills.<真实包命名空间>.<工具>`。
- 第三方/会话 MCP：`ba.lazytools.<来源命名空间>.<工具>`。

不得猜测示例名称。发现返回原始 ID、codeName、inputSchema、outputSchema 和 declaration。缺少 outputSchema 时为 `Promise<any>`，允许直接访问字段和继续传参；这不保证实际结构。有 schema 时仍生成精确类型；无法静态表达的 schema 细节继续由真实工具校验。

官方 TS AST 遍历在任何执行前拒绝静态、动态、嵌套和类型 import，也拒绝模块导出；force 不覆盖此边界。默认 strict 检查未通过时，返回行列、诊断和契约，嵌套工具数为零。force 仅允许忽略类型阻断，不能绕过语法、实际入参、身份与权限。

转译后程序在新的 V8 context 内执行，只提供 ECMAScript、工具函数、text 和 artifact。不给程序 Node 全局、require、模块加载器或宿主对象，也不支持动态代码生成。工具回包以 JSON 字符串跨上下文，在程序内部解析；错误在程序内创建。宿主桥接异常转换为字符串，避免宿主 Error 对象进入程序。既有用户沙盒仍为文件、网络、进程的实际执行边界，不宣称 Node vm 是多租户安全隔离层。

移除任意模块导入代理、签名帧和 HMAC 密钥；程序不能直接写进程 stdout。Go 串行派发已发现工具，沿用 `runLazy` 的用户、会话、权限、参数校验和证据，不创建第二套业务工具注册表。

## 文件、Python 与生命周期

平台 files 域使用当前会话的 `execution.Environment` 和路径解析，读写 UTF-8 文本，单文件最多 1 MiB；拒绝二进制或超限，不返回伪完整截断结果。更大的表由 Skill MCP 直接读写同一沙盒文件。

Skill 的 `mcp.json` 声明 stdio 启动入口及依赖准备。包绑定后按真实 MCP input/output schema 生成声明；TS 获取数据后可直接传给 Python，structuredContent 回到 TS。一次程序复用同一 Python 进程；完成、异常或取消后关闭。取消不能确认时返回 stop_unconfirmed，不承诺已清理。

runner 的 `ToolResult.Interrupted` 表示执行状态未确认，不能当作普通取消标记。已确认取消使用内部 `Canceled`，保留 Code Mode 输出和已完成/取消调用的审计引用；通用 hooks 不再将其覆盖为“已停止”，根循环仍写入正常的取消历史。停止未确认继续沿用既有中断保护，不宣称外部动作已终止。界面名称在 Go 历史投影和共享 React SDK 均映射为“执行程序”，自定义显示标签保留。

每次运行新建进程和变量，不提供跨执行内存。维持五分钟时限、64 KiB 显式输出和 3 MiB JSON 工具结果限制。完整参数与回包保存到当前沙盒 `.blade/code-mode/<run>/<call>.json`，模型仅接收显式摘要、错误及审计引用。

## 消费链与验收

工具结果沿用已有持久化、流式与历史投影，共享 agent-client/agent-react 同时服务内置 Web、扩展和嵌入式宿主。UI 协议回归与真实沙盒运行分别记录，不能互相替代。SDK 工具提供方继续透传 outputSchema。

新版验收覆盖缺省 any、已知 schema 错误、禁止导入的默认/force 零调用、三个域贯通、真实 Python 复用与清理、CPU 取消和用户/会话隔离；不依赖 Trade Advisor、真实行情或其授权。部署遵循 release Skill，备份数据、私有配置和匹配镜像后替换，失败回滚；用户要求本轮不推送、不提 PR、不修改 issue 状态。

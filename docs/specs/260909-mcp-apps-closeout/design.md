# MCP Apps 收尾设计

## 已有基础与缺口

基线 422812be0。PluginMCPRuntime 已实现会话 sandbox 调用；MCPAppResources 已归档 HTML、来源与输入/结果；MCPAppToolCalls 已有持久化请求去重但没有生产调用方。SDK 卡片为静态 iframe，Web 只有旧 resource bridge。提示词目前未过滤 app-only 工具。

## 交互与权限

SDK 提供 MCP App 组件，Web 消费同一实现。使用官方 AppBridge/PostMessageTransport，注册处理器后建立握手，发送归档输入/结果；历史恢复不重新调用 MCP。普通旧 resourceHTML 保留原组件，不能把旧 bridge 误认为标准 MCP 协议。

MCP HTML 放入不授予 allow-same-origin 的 sandbox iframe，得到不透明 origin；CSP 在任何 App 内容之前设置，限定资源与连接来源。不授予平台 cookie/token，不允许顶层导航。权限声明必须校验，无法安全授予的能力明确拒绝。若实际协议或浏览器验证证明必须使用独立 HTTP origin，则在接入前明确部署方案，不使用同源 allow-scripts + allow-same-origin 降级。

展开使用同一 DOM/iframe 的定位变化，通过原生 dialog.showModal 进入浏览器 top layer，避免聊天容器的 transform/overflow 裁切；收起用非模态 show 回到内联。桌面右侧、移动全屏，不卸载重建；Escape 也可收起。遵守 Chrome 103 基线，不使用 Popover API 或 AbortSignal.any。App message 进入共享待发送数据，保留 sourceId/sessionId；切会话后的旧回调不能修改新会话。用户确认发送复用现有发送入口，update-model-context 返回明确不支持。

## 服务端

BladeClient 调用会话级 MCP App API。Server 每次验证身份与会话 ACL，再按 sourceId 读取归档；请求不接受 server URL、alias、command 或用户身份。工具名只能属于归档的 App 可见工具集。调用使用现有 PluginMCPRuntime 与当前 session sandbox。

请求以 sourceId/requestId 持久化去重，未知结果不自动重试副作用。结果持久化完成后才发送事件，REST 恢复读取同一留档。取消选择只影响新提示词，不撤销归档历史能力。错误维持稳定分类，超时/取消清理进程与临时文件。

最新失败或未知结果恢复时，先发送最近成功的输入/结果以恢复可操作界面，再发送当前错误；不执行任何 MCP 请求。协议结果由 MCP 的 CallToolResult 序列化，省略未设置的协议 null 字段，保留业务数据里的 null。Go projection 的实时 tool_ui 与历史 tool_ui 均连接已有卡片投影，完成后收到卡片事件不能改变回合终态。

HTTP 请求体解析完成后，调用路由等待 ASGI http.disconnect；断连取消正在进行的工具任务并等待清理。不能用 request.is_disconnected 的轮询替代：在现有 middleware 下会在读取前被取消，导致浏览器离开后工具仍继续执行。

## 内置 Mock Center

提供内置 Connector 插件包和本地 App 资源，复用现有选择/准备/执行通道。现有 blade-hq/mock-center 是外部演示数据源，本 PR 不创建替代数据中心、不修改其仓库。Connector 在 sandbox 内调用其 HTTP 数据集目录、schema、只读 SQL 接口，提供数据集/数据表选择、真实样例预览与可编辑的分析问题，再通过 App message 加入待发送区。

数据源地址复用已有 MOCK_CENTER_URL，打包为插件命令参数；不转发平台凭据、不新增环境变量。未配置时工具明确反馈。安装来源明确为内置资源，外部插件仍由 BH 提供安装事实；不得为了测试绕过鉴权、自动激活或直接向历史塞卡片。离线验收保留内网 Mock Center，阻断公网；调用计数与错误/取消由独立验收夹具记录，不伪造产品数据或增加数据源写入能力。

## 验证与回滚

定向回归覆盖真实 bug、来源/ACL/幂等、visibility 与双通道。box 独立镜像/工作目录运行真实 sandbox，浏览器验证 Web 和 SDK，检查实际调用计数。记录 commit、镜像/hash、截图、操作步骤及限制，不用 fake runtime 代替 E2E。

回滚为撤销本 PR 的新增交互/内置包与接线，保留已有资源归档和通用 daemon 生命周期。无新数据库 schema、版本握手或默认公网依赖。

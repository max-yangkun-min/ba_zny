# 保存到当前用户沙盒并使用

BA 左侧「连接器」和聊天插座读取同一目录：`$HOME/.blade/connectors/<name>/`。工作区仅是生成和测试的暂存区；任务成功后必须将完整运行包保存到该持久目录。不要写 `builtin/connectors`、其他用户目录或服务端路径，不上传 BH，不登记商店插件。

在正常沙盒环境运行本技能的保存脚本，勿沿用探索子进程的临时 HOME：

```sh
python3 <本技能目录>/scripts/save-connector.py connectors/<name>
```

脚本先快速检查包，再通过当前用户的 Go 运行时校验暂存包，验证通过才替换已有包并保留备份，然后用环境中的 `BLADE_API_URL` 和 `BLADE_API_TOKEN` 请求 `GET /api/connectors`。返回 `discovered: true` 才证明 BA 已发现；无身份或目录接口失败时保留包，报告具体阻碍，不能冒充可用。不要把 Token 写进命令参数或输出。BA 不接受符号链接；包内只放普通运行文件和目录，单文件最多32 MiB、包文件内容合计最多48 MiB（运行归档另留空间），不能夹带凭据、浏览器 profile、日志或报告。

同名更新保留旧包到 `$HOME/.blade/connector-backups/`；BA 在名称、描述或代码变化时保留连接；服务地址、网页登录声明或授权字段配置变化时才要求重新授权。最终包的 manifest name 仍是 `<name>`；API 标识使用 `connector.personal.<name>`。

## 连接与认证

保存和发现不等于已连接。PA 提供 list_connectors / request_connector_connection 时，在聊天中发布授权卡片，用户点击「连接账号」完成正式连接；没有这组工具时才引导到「设置 → 连接器」。BA 用户使用左侧「连接器」。账号密码等表单认证支持时，点击「连接」完成表单；网页登录/扫码/授权须验证实际可呈现、完成和重连的路径。Cookie 输入框不属于可交付的认证体验。不需要安装插件或手动上传 zip。

## 生成时的测试（不经过平台连接）

保存前的测试由你自己启动 `server.py`，按 stdio JSON-RPC 发送 initialize、tools/list、tools/call，并在 `params._meta` 里放入测试用的 metadata（键名带 `cn.com.bladeai.agent/` 前缀）：

- 账号密码型：`credentials` 放用户提供的测试配置；从受控文件或环境读取，不写进命令参数和输出。
- 网页登录型：`browser_session` 放当前对话的会话 ID（环境变量 `BLADE_SESSION_ID`，子进程要显式传入），先调 connect 得到 `connection_state`，再把它放进后续业务调用的 metadata。

这些测试不写 BA 连接状态。测试结束关闭打开的标签页。

## 正式连接

生成任务交付「已生成，待正式连接」、业务名称、已验证能力及用户连接入口。PA 提供 list_connectors / request_connector_connection 时，确认包已发现后调用工具发布授权卡片，不再引导用户去设置页；没有这组工具的 PA 或 BA 使用上述管理入口。包括表单型和无配置的公共连接器，正式连接都由用户点击卡片或管理入口发起。发布卡片不等于智能体调用正式连接接口，也不表示已连接。卡片发布成功后结束生成交付，不在聊天里轮询或重复发卡；后续授权完成通知会续跑原任务。不要由智能体直接调用正式连接接口，或发送 BA 管理页/登录页链接。压缩包可附送，不能替代保存与发现。

生成时的测试登录不写 BA 连接状态，也不要把当前对话的会话 ID 作为 session_id 发起正式连接。用户之后完成正式连接，才可通过 lazy_tool_search / lazy_tool_run 使用，源标识为 `connector.personal.<name>`。只有平台连接状态为 connected 且应用内真实业务调用通过，才声明「已连接且业务验证通过」；这属于之后的使用验证，不追加到生成任务中。

网页登录包须声明 connector.authorization.type=browser 及真实 http(s) 登录 URL。用户从授权卡片点击「连接账号」，或从管理入口点击「连接」，打开登录面板，在呈现的沙盒页面完成登录，再点击「我已完成登录」。页面会新建或复用一个专用的沙盒登录会话（不是生成连接器的聊天会话），连接请求增加 session_id；服务端先验证登录会话归属，再把它注入 connect 的私有 browser_session。保存该 ID 到私有 connection_state，后续业务复用同一浏览器标签组。重连沿用这个流程。没有业务账号及必要只读数据的证据就不能声称已连接可用。

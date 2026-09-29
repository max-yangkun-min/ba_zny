# 飞书渠道与会话级 MCP：设计

## 架构

```mermaid
flowchart LR
  Feishu[飞书事件与交互卡片] <--> Adapter[feishu-ba-adapter]
  Adapter -->|用户 PAT; 普通 chat| BA[BA REST + Socket.IO]
  BA --> Loop[Python agent loop]
  Loop --> Provider[会话工具快照与选择]
  Provider -->|本机内部请求| Go[Go MCP 连接器]
  Go -->|会话 Bearer; tools/list, tools/call| Adapter
```

BA 只增加通用 MCP 来源能力。适配器保存飞书连接和每位用户的 BA PAT，签发绑定固定投递目标的随机 MCP token。没有服务账号代理授权；持有受限 Bearer token 即可调用对应适配器 MCP 资源。

## BA 数据与 API

- `POST /api/sessions` 增加可选 `mcp_sources`；每项有稳定 `id`、Streamable HTTP `url`、`bearer_token`、默认 `lazy`/`eager` 暴露模式及逐工具规则。仅创建时选择工具集合。
- 来源配置、工具目录快照、token、免审批标记和渠道 Context 均保存在服务端专用 `.resource-meta/<session_id>/`；该目录不进会话导出或沙盒挂载，导入会话文件也无法伪造这些控制项。创建前完成全部来源的发现；任一来源失败则创建失败。快照只含工具名、描述、输入 schema 和派生预算信息，不含 token。配置、快照与凭据各自原子写入且权限为 `0600`；普通会话详情不返回 token。来源配置查询只返回非秘密字段，轮换凭据使用跨进程文件锁。
- 渠道 Context 是带渠道、会话类型、会话 ID 与名称、BA 用户、当前发言人（名字 + 渠道 ID）、当前消息引用的原文和近期消息字段的结构，在对应 chat run 开始时按 `client_request_id` 取走；每条消息带消息 ID、发送人、渠道给出的时间标签和 Markdown 正文，正文由适配器负责从渠道格式转换。Context Contributor 把每条消息渲染成一个 Markdown 列表项（多行正文缩进续写），使 `form="diff"` 的增量只涉及新增和移出窗口的消息；结构不符的旧快照直接丢弃，不让轮次失败。排队中的多条消息不会互相覆盖，失败或取消也不会把飞书群聊背景交给后续 Web 对话。
- 规划模式不装载会话 MCP 工具；运行时调用也检查模式，避免从保留的动态工具入口绕过只读约束。
- 独立 owner-only 凭据更新入口按 session/source 更换或撤销 token；不通过聊天消息改配置。凭据目录中缺失来源键表示创建时选用匿名 MCP；显式 `null` 表示已撤销，后续工具调用立即拒绝，固定工具快照不变，避免撤销后降级为匿名调用。空字符串不是合法 Bearer token。
- URL 限定 HTTPS，允许 loopback HTTP 供本地服务。拒绝 URL 内嵌用户名、密码与 fragment；来源和工具名数量有界。
- `runtime_type=native` 不走 BA host 的 agent loop，因此创建时若传入会话 MCP 或免确认策略，应返回 422；不静默接受无法生效的配置。Demon 不增加专属 MCP 接线。
- TypeScript 与 Python SDK 的创建请求增加同名字段；来源查询、凭据更新和渠道 Context 使用 Swagger 中的 REST 接口，不增加 SDK 便捷方法或版本握手。

## 工具运行

创建会话时 Python 经本机 `/api/internal/session-mcp/discover` 请求 Go 连接器。Go 使用官方 MCP Go SDK 的 Streamable HTTP client 获取完整 `tools/list`；Python 校验后保存会话级工具快照。后续轮次只读取快照，按当轮模式和禁用规则重新组装工具，不再发出 `tools/list`。会话存续期间默认沿用快照；适配器新增或更新工具后调用 owner-only 的 `POST /api/sessions/{id}/refresh`，BA 用已保存的来源配置和当前凭据重新发现全部来源，校验通过后原子替换快照，并同步刷新技能快照，下一轮生效，对话历史不变。发现失败返回 502，原快照保留。刷新不改变创建时的 lazy/eager 规则，新增工具按来源默认方式暴露；lazy 工具名列在 `search_tools` 的描述里，模型可以直接看到。适配器按自身的能力版本号决定何时刷新，普通轮次仍不发出 `tools/list`。eager 工具以来源和原始工具名生成稳定的模型侧函数名，并以固定摘要消歧。lazy 工具只保存在本轮内部目录；`search_tools`、`inspect_tool` 和 `call_tool` 是三个常驻函数，`call_tool` 校验工具名称后委托同一 MCP provider。BA 检查 schema 的结构与体积，但不在 BA 进程内用来源 schema 匹配参数；参数由 MCP 服务端校验，避免恶意正则或递归组合规则拖住 worker。读取 schema 不会把 lazy 工具动态注册为函数。调用时从服务端专用凭据目录读取当前 Bearer token，不要求 SDK 每轮重新发送，也允许原有轮换和撤销入口生效。`ToolCallContext.tool_call_id` 作为 MCP request metadata 传给适配器，供投递幂等。工具结果按现有 `ToolResult` 投影；文本结果按 UTF-8 字节限幅，图片在发布给会话前检查编码、单图和总像素上限，避免小压缩文件在后续解码时耗尽内存；错误有界、明确，不自动重试写操作。

子智能体从父轮次的工具快照继承当前允许的会话 MCP eager 和 lazy 入口；动态 Skill 工具仍按原有子智能体隔离规则处理。

某个来源创建时发现失败，则整个创建请求失败，不保存不完整的工具目录。Go 限制单次 MCP 响应大小、分页数和累计工具定义，只返回名称、标题、描述和输入 schema；Python 再校验 agent 工具预算。工具调用的 HTTP 响应上限为 4 MB，图片内容相应限制在约 2 MB 解码数据；减小 MCP 协议解析对事件循环的影响。调用阶段每次从服务端私有凭据目录重新读取 token，使轮次中途的轮换或撤销也对下一次 MCP 请求生效。

会话创建者给出的 MCP URL 是不可信网络目标。每次请求先解析全部地址；默认只允许解析结果全部为公网地址的 HTTPS 来源。Go 将 DNS 查询并发限制为 4；按解析器顺序尝试已校验地址，只在连接尚未建立时回退。连接固定到已校验的 IP，保留原始 Host 和 TLS SNI，禁止重定向及环境代理，避免 DNS 重绑定改变实际目标。内网或本机适配器由部署管理员在 BA 容器内放置 `/etc/blade/session-mcp-allowlist.json`，按完整 URL 和预期 IP 显式放行，例如 `{"targets":[{"url":"http://127.0.0.1:3080/mcp","addresses":["127.0.0.1"]}]}`。解析结果必须全部属于该来源允许的 IP；配置文件不由会话 API 写入。

Go MCP 内部接口只监听本机，生产 nginx 拒绝外部 `/api/internal/` 请求；不另设进程间凭据。Python 的工具快照解析在线程池完成，MCP 网络与协议处理在 Go 进程中，不阻塞 Python event loop。无 MCP 来源时不增加网络和文件读取热路径。

渠道 Context 快照按请求 ID 单独保存，仅对应轮次消费。未入队的预写快照保留最多 24 小时；已持久入队的快照保留至该队列项被消费或取消，避免长时间暂停后丢失渠道身份。重复发送时从持久队列查询已领取的消息，不能只看不含 `claimed` 的活动快照，否则会把该轮 Context 提前删除。每会话最多 64 条，达到上限返回 429。排队消息被取消时一并清理对应快照，避免长期留下无主文件。
带渠道 Context 的排队消息必须作为独立轮次执行；「立即补充到当前轮」会返回冲突，不把这条消息的渠道身份错误归到正在运行的另一轮。

工具 schema 的引用只允许指向自身定义；`file://`、HTTP 等外部引用直接形成工具错误，不读取 BA 服务器文件或网络资源。BA 不解析本地引用的目标，也不执行来源给出的参数校验规则；该责任属于 MCP 服务端。

## 飞书适配器

独立私有仓库 `blade-hq/feishu-ba-adapter`。本地持久数据库保存绑定、会话映射、事件/回调去重、问题卡片状态、MCP token 哈希和发送幂等结果；应用密钥与 BA PAT 放秘密存储。入站飞书事件以事件 ID 去重，按发起用户的 BA PAT 通过 SDK 创建或恢复会话。MCP 工具不接受任意接收目标，只按 token 绑定的固定目标投递。回调先确认，再异步恢复 BA `AskUserQuestion`；卡片已回答后拒绝重放。

适配器在请求 BA 创建会话前登记短时的待绑定 MCP token，只允许完成协议初始化和读取工具列表，不允许调用工具。BA 返回 session ID 后才把 token 绑定到飞书会话；失败时撤销待绑定 token，超时未清理的记录也会自动过期。这样创建时发现可以通过鉴权，同时工具投递始终要求已经绑定的目标。

绑定链接使用 BA 已有 SDK 授权码流程：浏览器在 BA 登录并授权后只把一次性 code 发回适配器页面，适配器服务端按页面 origin 和 state 兑换 BA PAT，再按飞书一次性绑定码存入加密数据库。终端用户不需手动复制 PAT。

## 验证

- BA：无配置回归、跨 worker 重启恢复、owner 凭据轮换和非 owner 拒绝、真实 MCP lazy/eager 工具调用、取消/401/超时。
- 适配器：单元验证身份映射、token 目标约束、事件和卡片幂等；用测试飞书应用验证私聊、群聊、单选、多选、文件、Web 续聊。
- 热路径检查：Go 处理 `tools/list` 和 `tools/call`；Python 等待本机异步请求，普通聊天轮次不再发出 `tools/list`。

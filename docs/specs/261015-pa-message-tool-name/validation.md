# PA 消息发布工具名称统一（#3652）

## 方案与边界

PA 的 MCP source ID 是 `personal-assistant`，本地注册名是 `send_user_message`。
BA 将 provider `mcp_personal-assistant` 与本地名组合，再由 `llm_visible_tool_name` 转成模型可调用的 `mcp_personal-assistant__send_user_message`；连字符不会转成下划线。

main / worker 的 `include_tools` 均包含本地名，且 source 使用 eager 暴露。提示中的调用指令统一写完整名；删除角色里指向 `session:personal-assistant/send_user_message` 的 lazy 备用路径。runner 已排除 eager 工具的 lazy 搜索结果，误走 lazy run 时也会要求改用完整函数名，PA 无需再提示绕路。

本次覆盖 main、worker、email / user-rules / scheduled-work Skill、邮件与定时工具描述，以及定时触发时附加的执行指令。保留 MCP 注册名、白名单、本地幂等动作名及 lazy catalog 身份，避免改动实际分发协议。现有配置指纹包含方案文件，旧主会话在下一次配置同步时也会获得新指令。

本 PR 不改 HOME（#3648）、重复配置（#3651）、Hub 搜索，也不增加工具别名、模糊匹配、自动应答或状态机。普通 assistant 文本仍只进入 Debug，消息与附件继续由 PA 工具发布。整体首响稳定性由 #3650 跟踪。

## 验证方法

实现 commit：`524360e92`。

在 preview-app 的 PA 容器内运行当前源码打包出的独立服务模块，使用临时 Store 和复制的本次 solution；未替换线上服务文件或重启服务。只在进程内读取测试账号授权，不导出凭据。模型配置沿用该账号的 `ba/deepseek-4.1-flash`。

通过 PA 的真实 `/api/trpc/send` 提交同一句“帮我做一个最近一周大模型进展的 HTML 报告”。主会话已建 / 未建与用户沙盒运行 / 休眠组成四种状态，各重复 3 次。计时从提交请求开始，包含 PA / BA 准备时间；使用 `llm:tool_call:created` 记录首次工具名，以临时 Store 的 assistant 消息记录确认真实发布。每次首条消息后继续观察 12 秒，以核对委派；随后停止本次实验创建的会话，不等待报告全文生成。实验结束恢复沙盒原有停止状态。

额外执行两次短 HTML 制作与附件交付，检查 main 开始应答、委派和 worker 发布。实际请求 schema 从 BA `.payloads` 中提取工具名与消息发布指令，不保留请求凭据或完整用户历史；`priorToolMessages = 0` 的记录用于确认首轮请求。

未修改 BA 的 HOME 或 skill 预搜索路径，所以这里的计时不能和 #3652 原始实验做严格性能对比。测试不承诺模型以后每次都先发消息。

本地检查：PA TypeScript 检查通过，现有 mcp-tools / schedules / workflow / configuration 共 45 个测试通过，`git diff --check` 通过。未新增模板字符串断言测试。

## 报告请求的逐次结果

工具名 `send` 表示 `mcp_personal-assistant__send_user_message`；耗时单位为秒。

| 状态 | 次数 | BA 会话 | 首个工具 | 首个工具时间 | 首条用户消息 |
| --- | --- | --- | --- | ---: | ---: |
| existing-running | 1 | `2026-1015-1543-i14hbnvl` | send | 9.71 | 10.17 |
| existing-asleep | 1 | `2026-1015-1544-lcab7ef8` | send | 2.86 | 3.31 |
| new-running | 1 | `2026-1015-1544-lesh2gdk` | Bash | 5.56 | 8.46 |
| new-asleep | 1 | `2026-1015-1545-f74dvink` | send | 5.55 | 6.01 |
| existing-asleep | 2 | `2026-1015-1545-vk8wl5bq` | send | 2.73 | 3.10 |
| new-running | 2 | `2026-1015-1546-rxbvehrp` | send | 6.99 | 7.37 |
| new-asleep | 2 | `2026-1015-1546-6bmz9wrp` | send | 5.37 | 5.72 |
| existing-running | 2 | `2026-1015-1547-gy42dgcq` | send | 2.76 | 3.30 |
| new-running | 3 | `2026-1015-1547-xb0fgxnx` | send | 5.48 | 5.95 |
| new-asleep | 3 | `2026-1015-1547-aj1qxgc9` | Bash | 5.36 | 11.11 |
| existing-running | 3 | `2026-1015-1548-g7rxy8i1` | Bash | 2.82 | 5.70 |
| existing-asleep | 3 | `2026-1015-1548-moal0bf4` | send | 2.76 | 3.23 |

12/12 在 45 秒观察窗内发布主会话开始应答，12/12 后续调用委派工具。发布工具错误名为 0，开始应答前 lazy 搜索 / 执行为 0；3/12 先调用 Bash，9/12 首个工具直接发布消息。三个 Bash 样本保留在上表，属于 #3650 跟踪的执行顺序波动。本次结果只能说明这批样本没有复现错误名称，不能证明所有模型输出都稳定。

## 请求核对与剩余波动

已提取 26 个 main / worker 请求的角色指令与 schema，其中 8 个 main、7 个 worker 为首轮请求（无历史 tool 消息）。每个 schema 都提供 `mcp_personal-assistant__send_user_message`，main 的 9 处、worker 的 7 处角色引用均使用这个标识。

worker 样本 `2026-1015-1548-vy9rlaeq` 的任务要求中仍出现模型自己生成的“通过 send_user_message 直接把 HTML 文件交付给用户”，它不来自本次修改的静态角色或工具描述。这说明模型生成的委派文字还可能使用简称；不能把静态指令统一等同于禁止模型输出简称。该样本在 12 秒观察后停止，不能据此断言最终交付成功。

另一个短任务 `2026-1015-1549-oguspnxn` 由 main 直接完成，依次调用 Write / Read / Bash / 完整发布工具，PA 收到“做好了，见附件。”与 230 字节 `text/html` 附件 `message-outlet-verify.html`。该任务没有委派，因此单独增加 worker 交付验证。

原始脱敏证据保存在本地 `~/artifacts/pa-3652/`：`results.json` 包含逐次计时与会话信息，`events.log` 包含原始工具名事件，`request-schema.json` 包含实际角色指令与工具名，`history.json` 记录会话工具序列。凭据和完整模型请求未导出。复核首轮请求时使用 `priorToolMessages = 0` 的记录，其余记录仅用于角色与 schema 核对。

worker 交付样本：main `2026-1015-1551-p85xjyps` 在 3.55 秒发布开始应答，随后调用完整委派工具；worker `2026-1015-1551-3zvt0zz4` 执行 Write / Read / Bash 验证，再调用 `mcp_personal-assistant__send_user_message` 发布“做好了，见附件”与 159 字节 HTML 文件。PA 时间线只记录这三条发布消息（开始应答、交付文字、文件），未自动转发普通 assistant 文本。对应完整记录为 `worker-delivery-results.json`。

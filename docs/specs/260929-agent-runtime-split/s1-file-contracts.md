# S1 文件工具契约

切流后继续由 runner 的文件工具边界负责候选内容和结果语义，执行环境只负责文件与元数据落盘。

- `Write` 和 `Edit` 对 `skill_data/SKILL.md` 共用旧技能格式校验：YAML frontmatter、非空 name/description、必选章节和 Mermaid flowchart。无效 Write 零写入；Edit 在内存中验证候选后才写，保留旧失败反馈且不再需要先破坏文件再回滚。其他目录的 SKILL.md 不受技能编辑器规则约束。
- `workspace:changed` 只使用文件边界生成的 workspace-relative `changed_paths`。根外文件保留刷新信号但省略路径；绝对 `path` 仍是工具结果元数据，loop 不再把它当 UI 缓存键。覆盖现有 POSIX、Windows drive 和 UNC 路径。
- `Write.tags` 复用文件管理已有正规化，空结果默认为 `AI 生成`。sandbox adapter 在现有 `write_file` 请求中携带可选 tags，Linux 沙盒执行端在同次调用中写 xattr；Edit 不发送 tags，保留原标签。native adapter 不发送此字段，不要求用户电脑升级，也不增加其标签能力。xattr 不支持或权限不足仍按旧行为尽力处理，其他错误正常反馈。

验收使用 Python 旧 validator 与 Go 共用的静态样例、公开工具调用的零写入/有效反馈、路径矩阵、真实 sandbox TCP/xattr 和 native wire 例外。未新增 Python 回调、额外元数据 RPC、状态机或通用工具框架。

规划模式的 Write/Edit 除了校验根目录 `PLAN.yaml` 与候选内容，最终写入也必须共用 confined mutation。runner 通过执行适配器的 `WriteWorkspaceFile` 传既有 `write_file` 的 `root` 与 `agent_access=false`，由实际文件所在端解析父路径并拒绝最终符号链接；不会先跟随链接改写再等 ExitPlanMode 拒绝。普通执行模式仍走原 agent-access 写入，native 同样复用其已有 confined API，不增加 RPC、路径状态或 runner 侧远端 realpath 猜测。

## 成功结果与预览的完整审计

以 `FileToolProvider` 的 Write/Edit 分支为清单，统一恢复返回值与副作用：Write 保留字符数、可见性提示、规划解析反馈或技能反馈；Edit 保留替换数、校验和与技能反馈。Read 与 Edit 使用 UTF-8 errors=replace 解码后的同一全文 MD5；Edit 先校验原文再归一化内容及 old/new 的 CRLF。Office Read 的命令路径也先经过同一个 runtime resolver，随后才 shell quote，避免 `$HOME` 被当作字面文件名。

只有成功 Write 创建 artifact：工作区内使用相对路径；sandbox home 使用可打开的绝对路径；native 工作区外与 container-only 路径不发；所有位置的 `PLAN.yaml` 不发。二进制 Office/PDF/图片仅带类型和路径，文本带原内容；隐藏文件是否打开继续由已有 UI 规则决定。Edit 原来没有 artifact 事件，仍只刷新文件。失败写入不生成 artifact 或 workspace change。container-only 路径也沿用旧的跳过 tags 例外。

既有 `artifact:created` payload 作为工具结果的私有 metadata 随同一条 durable message 保存，root/child 共用结果边界。`EventsFromRecord` 对实时读取和重连读取产生同一事件，SDK 把原 socket 与 durable notification 接到同一个 mapper；重复送达使用已有 log cursor 去重。历史 bootstrap/reconnect 沿用原来仅实时揭示预览的语义：`replayed` artifact 只刷新文件，不打开旧产物或改变当前预览。没有增加公共事件字段、事件类型、独立写入记录或新状态。实际 Engine → Dispatcher → 文件执行适配器 → history reader 的 fixture 同时交给 SDK 与内置 Web 测试，验证工具结果先可见、CSV 自动预览、真实重连不抢预览、隐藏/代码/非当前会话沿用原显示规则。

## 订阅对账不重新订阅

`log:retract` 表示当前订阅要求丢弃临时投影并以 REST 对账，不是重新订阅请求。SDK 将历史窗口重载与公开 `reloadHistory()` 的运行状态校准分开：内部 retract / epoch 对账仅重载历史；用户显式重载仍校准运行状态。否则 `retract → reloadHistory → session:subscribe → retract` 会不断替换订阅，把正在生成的 artifact 当成回放，既阻止自动预览又反复请求历史。

验收覆盖初次 retract 对账尚未返回时的实时 Write、重复送达、显式重载及真正重连。对账保留 timeline/paging 失效与较新实时内容，旧 artifact 仍只刷新文件；不放宽 `replayed` 预览守卫，不增加服务端状态或 Socket 协议字段。

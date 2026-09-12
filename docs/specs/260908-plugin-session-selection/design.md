# 会话插件选择（#2272）

> 2270 相关实现只在 session sandbox 中执行插件 MCP。本文历史段落中关于“activated 通知同步 daemon”的表述已废弃；daemon 仅保留非插件 workflow/hook 等既有能力，不得据此新增插件发布路径。

用户展开会话插件列表时，从 BH 读取该用户已安装的插件。安装事实不代表下载、准备或会话激活。新会话默认零选择；首次选择才下载运行所需内容。

## 状态与持久化

新增 sessions.plugin_selection JSON 文本列作为内部会话 meta，NULL 表示空集合。公开 extra_info 仍完全属于调用方，不承载内部状态。现有会话 ACL 使用平台映射后的 BA user_id，插件没有单独的身份体系。沿用现有单插件 activation API，响应收窄为 name/active/status/reason（SDK SessionPluginActivation），不在取消响应中伪造 BH 安装事实；数据库事务先取得写锁再读改写，避免不同 worker 并发丢失选择。

active、installed、ready 是独立事实：active 只来自会话数据库选择；installed 只来自本次 BH 结果，BH 不可达不推断为卸载；ready 只来自首次可信包安装时写入 Host-only metadata 的直接 Skill inventory，以及当前投影文件能否安全读取。inventory 不保存用户文件副本，不从之后可写包目录重新推导，也不触发恢复或覆盖；首次写入失败时，后续激活仅从可信缓存补齐这份 metadata，不重装或改写运行文件。

选择先提交，再准备资源。激活在写入安全的单段插件名并提交选择后，先按会话已认证 BA user_id 准备权威 HOME，之后才创建 Store、访问 Hub 或写入文件；列表在读取 readiness 前也先准备 HOME，冷 worker 不得沿用选择器期间建立的本地 HOME。HOME 或 BH 不可达时仍返回本地 active 项及错误，使取消保持可用；取消本身只修改数据库，不准备 HOME、不访问 BH。会话内插件文件和状态写入复用现有文件互斥机制，锁内核验会话存在；Index.delete取得同一稳定文件锁后执行短数据库删除，因此跨 worker 准备写入要么在删除前完成，要么因会话不存在而不落盘。文件锁位于workspace的固定1024槽锁目录，避免删除session目录后换锁inode或锁文件无界增长；大文件IO不持有SQLite全库写锁。异步删除在线程中等待文件锁，并在请求取消后等待实际删除结果完成清理，再决定是否恢复会话。准备成功、失败或晚到结果均不得修改选择。列表和准备共用同一只读可用性检查，绝不自动恢复或覆盖用户编辑。取消不删除已准备的 Skill/MCP 文件，不触发 daemon 同步。重新打开会话从数据库恢复；不读旧 session-activation.json，不从已有文件推导全选。

## 获取与执行

AccountSync 仅对账 workflows/hooks，插件不再自动下载、更新或卸载。第一次激活复用 HubClient 下载与 ResourceStore 的安全解包、真实 Skill 准备；解包保留普通可执行位，禁止恢复 setuid/setgid 等特权位；已经取得的包直接复用。MCP 配置保留在原插件中，不合成 mcp-* Skill。成功准备后沿用 activated 通知同步 daemon；失败不伪报可用。

本 PR 不实现 MCP list 与调用、认证配置、提示词 diff、Apps 或自动更新；这些由 #2274/#2275/#2276 等子任务继续完成。后续提示词数据源读取 selected_plugins(session_id)，不能从文件存在推导选择。

## 验收

离线 fake BH 覆盖列表/后台同步不下载、首次选择下载一次、取消文件不变、失败后选择保留、准备晚到不覆盖取消。真实 SQLite 的两个 SessionIndex 实例并发修改不同插件，重建实例恢复同一选择；公开 extra_info 覆盖不影响内部选择。会话删除取消等待中的准备，不能重新创建已删除资源。Web 只在用户展开时查询列表，SDK 沿用相同 API。

## SDK 与 REST 首次访问

SessionPluginSelector 位于 agent-react，默认 AgentChat 直接提供；内置 Web 消费同一组件，不要求集成方重新实现列表/选择/失败重试。查询仅在展开时发起，修改响应先合并已提交状态，再刷新 BH；刷新失败不覆盖勾选。请求生命周期以会话隔离，忽略旧会话晚到结果。REST-only 请求把当前 bearer 的 PAT 解析器传给 Host，在选择提交后按需解析，不依赖先连 Socket.IO，也不让取消依赖 BH。上游非 JSON 响应统一归为可重试的 HubError。

## 准备结果与资源上限

沿用既有每会话每类最多 12 个资源的上限，只限制实际准备，不截断 BH 选项或回滚用户选择。下载前预检，跨 worker 写锁内再次检查，并将缓存落盘与首装放在同一临界段；已准备插件可复用，取消不释放保留文件占用的名额。达到上限时明确提示新建会话使用其他插件。

| 情况 | 选择 | 准备与响应 |
| --- | --- | --- |
| 已准备 | 保留 | 校验清单后复用，不覆盖内容 |
| 尚未准备且有名额 | 保留 | 下载后锁内复查，至多一次安装 |
| 名额已满 | 保留 | 不再落盘缓存或安装，返回明确原因 |
| 操作失败或状态账本不可写 | 保留 | 返回 error；账本记录尽力完成，不能将已提交选择变成 500 |

## 终审架构审计（暂停逐条修补）

截至本轮终审，原始 Codex 意见达到 22 条，停止继续按入口补条件。问题集中在插件发布事务、只读 readiness 与迁移契约三个边界，以下是不变量和后续重构范围。

1. **三类状态不互相推导。** `active` 只读 sessions 表；`installed` 只读本次 BH 结果（失败为 `null`）；`ready` 只读 Host-only 的可信 inventory 与当前投影文件。取消既不删除文件，也不回收 Skill discovery/调用能力；#2276 才把选择放进 Context。
2. **一次安装是 create-only 的两态 Host 发布。** 会话级 server-owned、未挂载的可信缓存先产出 canonical `package_files`、经实际 sanitized staging 得出的 `projection_files` 和 direct-Skill inventory，并原子写入唯一的 Host-only intent：`state=staging`、digest、source 和两份 inventory。随后只创建 `package_files` 中缺失的每个文件，以及 direct-Skill inventory 中缺失的每个 Skill 子目录；已有目标绝不交换、覆盖、回滚或作为 last-good 备份。全部 required package 文件和 `projection_files` 叶节点已创建或保留后，原子把同一记录改为 `state=published`。staging 重试固定读取记录的 digest 和 inventory，只能使用该 digest 的可信 cache；cache 已丢失时保留 staging 并报错，绝不用较新的 BH 包补缺。准备配额统计全部 Host record（staging 和 published），但 staging 不暴露为已准备列表。私有 staging 位于未挂载的 Host-only metadata 树，发布用 no-clobber 文件创建；失败调用自行清理，通用同步 cleanup 不触碰它，避免并发删除另一个 worker 的 staging；会话删除时才整体清理该 server-owned metadata。不得删除任何已可见目标。已发布重试只读或补 Host metadata，不复制、恢复或覆盖用户运行文件。插件 availability status 保存在独立 Host-only 命名空间，不能和插件名冲突。
3. **readiness 是一个有界、只读结果。** inventory 缺失/不合法、manifest 或投影 I/O 失败、符号链接、非普通文件、超出 `skill_read_bytes` 的文件和非 UTF-8 都映射为同一个不可用结果；列表与激活复用它。读取以 no-follow descriptor 链打开，先 `fstat` 检查普通文件和字节上限，再流式解码。删除现有由列表和激活各自拼装错误状态的分支。
4. **迁移有唯一跨语言入口。** 每次 Alembic 单 head 变化必须同时更新 `ba/internal/db.RequiredRevision`；Go 的 `TestRequiredRevisionMatchesAlembicHead` 与 Python migration collection 一起验证，部署网关只接受这一 head。

| 故障窗口 | active | 文件与 Host metadata | 可见结果 | 后续动作 |
| --- | --- | --- | --- |
| BH/HOME 不可达 | 保留 DB 值 | 不访问 fallback Store | 已选项可取消，installed=null/error | 下次请求重试 |
| staging 记录前失败 | 保留 DB 值 | 无发布内容 | error | 重试完整准备 |
| staging 后、任一 package_files 或 Skill 目标创建前/中失败 | 保留 DB 值 | 只清本次私有 staging，已可见目标原样保留 | error | 从记录 digest 的可信 cache 重试并只补缺失目标 |
| staging digest 已失去 cache、BH 已返回新 digest | 保留 DB 值 | staging intent 与可见目标不变 | error | 不下载或使用新包；等待原 digest cache 可用 |
| 包和全部 inventory Skill 目标存在后、published 记录前失败 | 保留 DB 值 | 可见目标和 staging intent 保留 | error | 只原子改写 Host record，不修复文件 |
| published 后 inventory/运行文件读取失败 | 保留 DB 值 | 不改运行文件 | error | 用户修复文件后重试 |
| 用户删改投影或 manifest | 保留 DB 值 | 不恢复、不覆盖 | error | 用户修复或显式重新准备 |
| 会话删除/daemon 收尾 | 保留删除语义 | #2283 生命周期屏障负责 | 不留下远端资产 | #2283 集成验证 |

删除导致会话不存在仍按原领域错误处理，不吞掉删除屏障。

# 知识库 Context 与 Blade CLI 迁移（#2717）

## 目标与边界

知识库选择只是一份供模型判断检索范围的 Context，不是 Agent loop 的运行状态。搜索由沙盒内的
`blade kb search` 发起，经同源 Server 代理使用会话所属用户的 Hub 凭证；Engine 不注册 KB 专用工具，
也不补填、继承或清空搜索参数。

本次不改变 Hub 的权限、排序和默认搜索范围，不预读文档正文，不监听 KB 元数据或索引 revision，
不为旧隐式 scope 保留双轨兼容。旧历史里的 `kb_search` tool call 仍按既有投影渲染，但新运行不再产生它。

## Context 契约

- Socket 的 `kb_ids` 缺失表示没有新的声明，loader 保留历史中最近一次成功的选择。
- 显式空数组表示清除；投影器写出标准 Context removal。
- 非空数组先解析 id、名称和 `agent_hint`，只注入元数据，不注入文档或搜索结果。
- source identity 为 `knowledge-base-notes/selection:<ids>`，注册策略为 `once`。相同选择不因 Hub
  元数据变化重复注入；不同选择形成新的 source，并以通用 `replace_contribution` 标记声明取代同一
  contribution 的上一份选择。历史保留审计链，模型以最后一份 replacement snapshot 为准。
- Context 的可见性、压缩恢复、进程重启和多 worker 行为全部由分支历史与 `ContextProjector` 决定，
  不新增进程内字典、锁或会话字段。

AskUser 的 root 续跑如果显式携带选择，仍装配这份 Context。挂起 child 的回答继续使用 child 已冻结的
Context；该路径不启动搜索，也不新增 KB 专用恢复状态。后续新的 logical loop 会从历史读取选择。

## CLI 契约

`blade kb search <query> [--kb <id,...>] [--top-k <n>] [--json]` 是唯一新增搜索运行路径：

- `--kb` 可选；传入时去重并原样送到 Hub，省略时使用 Hub 的公开默认范围。
- `--top-k` 最大 80，省略时由 Server 使用默认值 8。
- CLI HTTP 超时 65 秒，Server 到 Hub 超时 60 秒；不自动重试，避免一次模型调用产生重复搜索。
- 命令随 Bash 工具取消而终止；超时、权限、Hub 不可用和协议错误只让本次命令失败。
- 文本输出为带 `[n]`、库名、文档名、页码、摘录和原文地址的有界列表；`--json` 保留 Hub 的稳定结构。

## 覆盖与兼容

- Socket、Agent Board bootstrap、AskUser、fork、background 和重启不再读取 Engine KB scope。
- REST 代理继续只做认证和 Hub 状态码透传；CLI 可用于联网 Hub 与离线部署中的本地 Hub。
- Web/SDK 保留旧 `kb_search` 历史渲染，不把调试或专用 Python tool 协议扩散到 SDK。
- replay 不合成搜索记录；CLI 调用作为普通 Bash 历史自然参与流式、历史和回放投影。

## 验证

- 静态扫描确认 Engine、Context loader、fork 和 tool registry 不再出现 KB scope / provider。
- Python 定向回归覆盖 Context identity、元数据失败降级、Socket 新消息和 AskUser 显式选择。
- Go 测试覆盖搜索参数、认证代理、文本/JSON 输出、错误与输入上限。
- Python lint、Go test、Web type/lint 与生产构建按改动面执行。

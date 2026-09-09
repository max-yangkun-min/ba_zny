# 会话插件 MCP 提示词投影(#2276)

> 父 issue:#2270。本设计只描述 #2276 这一个切片;MCP Apps、历史卡片调用与
> UI 渲染由后续子 issue 处理。

## 目标

把「会话选择了哪些插件、这些插件的 MCP server 自动发现了哪些工具」以
append-only diff 投影给模型,作为只读索引:重复 list、顺序变化、晚到的相同发现
不重复注入;取消选择用 diff/removal 表达;秘密永不进入提示词;daemon-backed
session 不投影任何入口。

## 数据源(只有两个)

1. 会话数据库的 `plugin_selection`——选择是唯一的事实来源。取消只改 DB,
   不删除文件,因此已准备但已取消插件的 snapshot state 仍在磁盘上,渲染时必须
   按 `selected` 过滤,不能从文件存在推导选择。
2. `PluginMCPRuntime.snapshot(session_id)`——#2275/#2273 持久化的、按
   plugin/server 拆分的非秘密 state(alias、status、tools、command、error_code)。
   投影只读,绝不触发 `mcp2cli --list`,也不修改选择或状态。

渲染只允许读取白名单字段:plugin、server、status、tools[].toolName/name、
command、error_code。`config`、`auth`、错误正文、URL、headers、env 名、token
一律不读——它们可能携带秘密或不可信内容。

## 内容格式

纯文本、行式、无指令语气;所有条目行以 `* ` 开头(行首 `- ` 会被 diff 语义
当成"移除"),工具 id 等自由文本做控制字符折叠与长度截断,防止把 MCP server
返回的不可信文本伪装成新的 diff 行。

- ready:展示入口命令(模型在沙盒里运行的真实 wrapper 命令)与排序去重后的
  工具 id,并提示参数细节按需用入口的 `--help/--list` 获取。
- preparing:只给"正在准备"状态,不给可能漂移的旧清单。
- error:只给稳定、非秘密的 `error_code`(缺凭据/认证/不可达/malformed/超时/
  取消/discovery 等)+「选择已保留,可重试」;不展示错误正文与陈旧工具清单。

排序稳定:插件名、server、工具 id 统一排序;list 顺序变化不改变内容 →
content revision 不变 → 投影器 retained,不重复注入。取消后内容消失 → 投影器
追加 removal 条目;之后无变化不再追加。

## 接线

新增一个 `runtime-context` / `form="diff"` / `key="plugin-mcp-capabilities"`
Context contribution(`host/prompting/builtin/plugin_mcp.py`),内容由 Engine 的
resolver(`render_session_plugin_mcp_capabilities`)按上面两个数据源生成,与
knowledge_bases/connected_computers 走同一条 resolver → AssembleContext →
PromptAssembler → ContextProjector 链路。投影仍由现有 open_step 完成:变化时把
context entry 追加进历史并 emit `context:entry`,直播(WebSocket)与 REST 历史/
刷新/恢复消费同一份 entry,天然满足"流式与历史一致"。

daemon-backed session 在 resolver 最前面拒绝,返回 None(不生成 tool_command,
`PluginMCPRuntime.snapshot` 的沙盒门禁也保证 daemon workspace 路径不会漏出来);
只有选中插件但 snapshot 瞬时读不到时,resolver 返回 unavailable 哨兵,投影器
保留上一版而不写 removal。fork 的子智能体与父级共用同一 resolver(同一会话
沙盒),提示词同步投影。

## 非目标

不合成 Skill、不修改 daemon、不做 server/tool 级激活或强制能力撤销、不实现
Apps 卡片/历史调用(后续 #2278/#2287)。

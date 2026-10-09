# @ 搜索与对话插件选择一致

关联 #3442、BIG #3301；基线 c94b2016a。

新建页的插头选择保存在 `blade.pending-connectors`，`use-create-session` 在首条消息前准备配置并激活为 `sessions.plugin_selection`。此前新建搜索只传 query，Go 用 user 身份列出全部安装包，因此未选择的通讯录和知识库也执行搜索。

| 路径 | 选择来源 | 搜索与发送 |
| --- | --- | --- |
| 内置 Web 新建页 HomeInput | pending-connectors 草稿 | 搜索逐次读取同一 store，发送前由现有流程激活 |
| 共享 ChatInput 已有会话 | sessions.plugin_selection | 服务端读取，客户端不能覆盖；内置 Web、扩展、嵌入均消费此组件 |
| 扩展无会话 Composer | 无待选插件入口 | 共享搜索默认空名单，创建会话后才按会话选择搜索 |
| 嵌入式 blade-chat | 绑定或自动创建的会话 | 共享 ChatInput 使用会话 ID；未建会话时空名单 |

共享 `getPluginSuggestionItems` 接收可选 pendingPlugins。无会话且名单为空直接返回空候选；非空时在 `/api/plugin-mentions/mentions` body 传 `plugin_selection: string[]`。已有会话请求不传这个字段。

Go handler 只给账户 mentions 调用设置请求级 selection；Store.owner 统一决定范围。没有传名单也按空选择，已有会话始终读 SQL。所有 selected 包仍走 pluginSources 对组织、用户、安装包与配置的准入；请求里的名字不授予安装权限。账户安装目录仍可列全部安装包，它用于插件管理与包准备，不代表本对话启用。

首页候选 scope 包含草稿数组引用，改选择立即取消旧请求及候选；查询回调直接读 store，避免 Tiptap 长期持有旧渲染快照。复用 SDK 现有取消机制，不新增状态机。

升级无表或字段迁移，新建页继续读取原有草稿，已有会话选择保持。旧前端未传选择时账户搜索返回空结果，因此镜像升级需一起交付内置 Web；没有新增版本握手。回退镜像不损坏数据。

本项不改变 Host 的恢复与排空：Host 重启从期望清单恢复，插件升级继续等在途请求再停旧进程，网关重启期间搜索可重试。Host 不可用沿用现有业务失败提示；没有选择时不会调用 Host，普通聊天保持原路径。

本 PR 不做插件配置、进程管理、历史引用、已选条目自动启用流程重构。回归测试只验证本次 bug：新建空/所选/无权安装、会话开关与伪造覆盖、跨用户会话，以及 SDK 请求范围和空选择不准备包。

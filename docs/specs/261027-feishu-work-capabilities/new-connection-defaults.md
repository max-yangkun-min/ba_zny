# 新连接首次启用意图

新连接在 finish 前必须保持 BA 不可执行，但它的 enabled=false 原来与用户主动停用相同。授权中刷新、关闭详情再返回后，UI 仅凭 app_id 判定为旧连接，错误地在首次 finish 保存 enable:false。旧 SW 暂停并未复制到新 connection；两个状态分开处理。

BA 为新创建的绑定持久保存 activation_pending=true，并在所有公开授权 View、诊断 connection 中提供布尔值。UI 据此恢复新连接首次启用意图。只有成功 finish（含显式 enable:false）或用户明确停用才清除；失败 finish、计划、检查、取消与轮询不清除。移除和权威 404 仍清空整个绑定，空槽位的 activation_pending=false；真正创建新 ConnectionID 后才置 true，即使关联相同 Feishu AppID 也按新连接处理。并发停用受现有 CAS 保护，迟到失败结果读取当前本地意图后回显。

旧 State 缺字段默认 false，不推断历史停用意图，不自动更新当前用户状态。服务端继续尊重显式 enable:false，未完成 finish 不允许执行；不恢复任何已有暂停订阅。首次完成后的 PA 绑定仍走既有独立入口，不增加后台编排。SDK 新增可选布尔字段，旧服务端缺字段由 UI 保持已有兼容行为。

验证范围：新建/准备与失败后重读、诊断公共字段且无 PAT、成功 finish 三类 enable、显式停用及旧数据、移除全清、并发停用后的成功 CAS 拒绝和失败结果回显；共享 UI 另覆盖授权中重挂载、首次完成自动绑定及旧停用/暂停保留。

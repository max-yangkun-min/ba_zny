# 知识库文档列举分页

关联 #3808。旧 CLI/路由已退役，当前内置 knowledge-library 仍有相同的第一页问题，因此在现有插件链路修复，不恢复旧实现。

管理 REST 转发 Hub 已支持的 offset/limit，校验 offset>=0、1<=limit<=1000。list_documents 工具公开同样参数并提示满页后继续读取；工具定义从 Pydantic 生成。Web 共享的 listDocuments 顺序读取到不足一页，使用原 BladeClient 和调用方 signal，所有管理页消费者得到完整列表。权限、账号 token、库范围与搜索接口不变，不提高默认页大小来掩盖问题。

隔离 201 份文档样本验证 REST 与工具跨页无缺失/重复，upstream 仍校验同一账号 bearer；Web 验证两次分页请求与 signal 传递。原搜索回归独立执行，不把列表页数作为召回条件。分页会增加大库管理轮询的 HTTP 次数，这是完整列表的必要成本；不在普通聊天启动时预取文档。

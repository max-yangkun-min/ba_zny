# R02：输入历史保留编辑器引用身份

## 目标与边界

首页 HomeInput 与 SDK ChatInput 共用输入历史。旧实现从序列化文本中的名称反推 KB/topic 节点；同名、前缀重叠和重复提及会丢失或错误分配身份。本改动遵循 R02 方案：历史的唯一来源改为 editor.getJSON()，召回直接 setContent，不再经过名称匹配。发送时仍用原有 serializer、KB collector、topic collector 派生消息字段；模型 Context、后端历史、身份语义不变。

## 存储与 SDK 行为

按 agent-react README 的内部子入口约定，rich-input 随包发布但不属于承诺稳定的公开 API。InputHistoryEntry 保持既有第一方导出名称，内容改为 { version: 2, document: EditorJSON }。useInputHistory.addEntry 接收编辑器文档，navigateUp 接收当前编辑器草稿，navigateDown 返回原始草稿文档。本期所有第一方消费方同步改用 entry.document 召回，不能依赖历史显示文本重建引用。原有 buildEditorDocumentWithKbMentions/buildEditorDocumentWithMentions 导出保留，历史入口不再使用它们。initialDraft/externalDraft 仍保留纯文本入口。

写入和读取都会按实际输入框 schema 复制文档：只接受 doc/paragraph/text/hardBreak 和现有五种 mention 节点，节点属性按白名单复制，简单格式 marks 按输入框支持范围复制。非法结构或身份整条忽略；未知属性不进入编辑器。导航返回独立副本，避免编辑器或消费者污染后续历史。历史没有独立附件记录，fileMention 的 path/name 随文档保留。

保留 sessionStorage key、50 条上限和现有会话切换重置。旧纯字符串或 text/kbMentions 格式按版本失效，不迁移、不猜测身份。召回时按当前选定 topic 移除其他 topic 的资产节点，保留用户正文及 KB 引用。此改动不新增身份管理或 mention registry。

## 验证

共享 round-trip 测试覆盖同名不同 ID、前缀重叠、重复提及、多行、KB+topic 混合、手打 @、旧格式、非法 JSON、草稿恢复、50 条上限、会话切换和 topic 切换。真实 HomeInput 与 ChatInput 执行发送→ArrowUp→再次发送，核对前后文本和引用 ID 一致。另运行两包 typecheck 和相关现有输入框测试。

## 非目标

不修改服务器历史、Context 投影、引用检索策略、公共 helper 导出、根级 CI/锁文件或用户身份生命周期。

## 身份切换隔离补充

resetInputCaches 的既有登出、换账号和换后端边界会同步清理所有 input-history:* sessionStorage 项，即使没有挂载输入框也执行；不清理其他存储。存储清理与小型 history generation 位于无 React/富输入依赖的 runtime 模块，避免反向依赖。

HomeInput/ChatInput 将当前 client 传给 useInputHistory，挂载 hook 通过 R10 的可退订 reset 订阅清空 entries/cursor/draft。历史 callback 捕获当前 generation，reset 前开始的异步发送即使在 reset 后才调用旧 addEntry，也不能重新写入旧身份的文档；当前身份的新 callback 正常保留历史。旧 navigation callback 同样失效。不增加账号状态机或新的鉴权框架。

增加 A 写入引用后卸载→logout/reset→B 挂载不可召回、未挂载时清理多会话历史、无关存储保留、已挂载草稿/导航重置、旧发送 callback 失效和新身份正常写入的回归测试。

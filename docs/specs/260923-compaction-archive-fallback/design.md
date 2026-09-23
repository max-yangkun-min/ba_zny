# 设计说明

## 边界与时序

`Archiver.write()` 返回 transaction 才表示准备完成；其内部写入失败会自行回滚。`Summarizer.summarize()` 的异常单独标记为摘要失败。普通失败或不足三次的强制重试仍回滚 transaction；第三次及以后强制重试只有在摘要阶段失败且 transaction 已存在时，才将准备好的 transaction 交给截断降级路径。

降级路径复用该 transaction，提交归档后在 compaction 历史中写入相同的 `archived_files`，并把相对路径列在占位摘要里。没有可保留归档时继续创建空归档并保持原有占位文案。若降级的 token 计算、归档提交或历史写入失败，回滚 transaction；降级期间取消同样回滚并发出 `compaction:abort`。原始历史 entry 仍保留在会话记录，分支语义不变。

## 数据与消费方

复用既有 `compaction.data.archived_files`、`archive_dir` 和 `compaction:end` 事件，不增事件类型或 SDK 协议。所有成功路径的结束事件都带 `archived_files`，使实时投影与历史条目得到相同的清单与数量。共享观看者可看到占位摘要中的相对路径，但异常原文仍只写服务端日志。

## 验证

定向用例构造含不可重复大型技能工具结果的历史，前两次摘要失败后检查回滚，第三次失败后检查归档文件、历史 metadata 和占位摘要路径一致；再运行压缩失败、取消、归档提交异常与流式/历史投影相关回归。Python 热路径没有新增等待或 I/O；只在降级路径复用已写好的归档。

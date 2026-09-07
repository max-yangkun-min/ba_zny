# 请求副本降级与空增量归因（#2429）

## 已复现的边界

`_engine_compaction` 将 `LLMClient.prepare_history` 传给精确 token counter。
`estimate_token_count` 找到 usage baseline 后，无新增可见消息时仍把空 delta 交给 counter。
过去 counter 会经过 repair 合成“请继续。”并计入额外 token，且产生与真正发送完全一样的 WARNING。
这一路径不发 LLM 请求，不改写历史；因此无法仅据该日志证明当轮 LLM 丢失上下文。

## 修复

空增量计数返回 0，不准备虚构请求，也不重复计 generation prompt。
预览用途（预算估算、payload 日志兜底）只记录 DEBUG；真正 complete 使用发送标记记录 WARNING。
last_resort 的现有 Repair/detail 和 source_entry_ids 保留原始输入来源，区分输入已空、首次 repair 后空、safe-boundary 后空，并如实说明是否合成 user。
既有 payload decision_trace.repairs 直接承载该信息，不新增 trace 存储或公开协议。

## 验证与限制

回归覆盖真实 token counter + 消息准备回调的空 usage delta，验证计数不膨胀、无虚构请求、原输入不变。
覆盖空输入与全部无效角色被删除的不同归因，以及预览/发送日志区别。现有 repair 测试继续覆盖正常 user 合并和中断工具恢复。

provider 消息转换循环为每个输入都追加消息，图片转 user 只增加消息；当前转换本身没有删除整条消息的分支。因此输入非空而 repair 前为空不是该实现可达路径。

没有线上 7 次原始 payload，不能确认它们是否都来自预算估算，299 条日志的完整分类仍待实际样本。
本 PR 用 Related to #2429，不关闭总项。不修改持久历史、provider 兜底内容、重试策略或用户提示。

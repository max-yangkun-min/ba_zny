# 本地 token 计数

支持规则、校验摘要、下载地址和默认值见 [client.py](client.py)。
以下说明本地计数与远端口径对齐的取舍。

## 为什么校验 tokenizer

支持判断以已确认的 tokenizer 文件为依据。摘要校验用于识别上游文件变化，
保证本地计数使用预期的词表。

正常计数使用本地资源，下载在预热阶段完成，使计数热路径保持低延迟并支持离线部署。
当前加载、预热和失败行为见
`TokenizerClientConfig` 与 `TokenizerClient._ensure_tokenizer_json`。

## JSON 序列化口径

远端 HuggingFace chat template 的 JSON 序列化与 Jinja 默认 `tojson` 不同。
key 排序会改变 token 边界，HTML 安全转义会把字符展开，导致本地与远端计数不一致。
序列化按模型服务的消息模板对齐，实现在 `TokenizerClient._tojson_filter`。

DeepSeek V4 使用官方消息编码。
编码与模板资源见 [data/](data/)，实际选择由 `client.py` 决定。

思考内容按 provider 契约回放，以满足后续请求对思考字段的要求。
当前回放策略见 [compat.py](../llm/compat.py) 与 [messages.py](../llm/messages.py)。

修改模型上下文窗口时，沿调用方检查配置与压缩实现。

# LLM 返回结构修复的边界

这里处理模型返回消息的结构偏差，使其在执行工具前成为正常的 assistant message。
工具参数偏差属于
[tool patches](../../../../../../host/src/blade_agent/host/tool_host/tool_patches/README.md)，
模型能力与请求配置属于
[LLM compat](../../../../../../host/src/blade_agent/host/llm/compat.py)。

结构修复是纯消息转换，工具执行与业务事件由运行时负责。
已有标准工具调用时保留原调用；从正文提取调用后移除对应文本，使历史与前端只展示一份内容。

当前修复与模型匹配统一见 [registry.py](registry.py)，类型约束见 [types.py](types.py)。
新增修复按这些定义接入。

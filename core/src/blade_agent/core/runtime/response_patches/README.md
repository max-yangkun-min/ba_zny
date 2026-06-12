# LLM Response Patches

这个目录统一管理“模型返回内容不符合 OpenAI-compatible 预期”时的修复逻辑。

## 什么时候放在这里

当模型返回的 assistant message 结构有问题，但可以在进入 agent loop 执行工具前安全修复时，放在这里。

典型例子：

- 模型没有返回标准 `tool_calls`，却把工具调用写进 `content` 或 `_reasoning`。
- 模型返回了可确定修复的字段格式问题。

不要在这里处理请求参数、thinking 开关、图片能力等模型能力配置；这些属于 `host/src/blade_agent/host/llm/compat.py`。

## 当前 patch

`qwen_35_xml_tool_calls.py`

修复 `qwen3.5` 系列返回类似下面内容的问题：

```xml
<tool_call>
<function=Write>
<parameter=file_path>example.txt</parameter>
</function>
</tool_call>
```

这段内容会被转换成标准 OpenAI `tool_calls`，并在来源是 `content` 时从 `content` 中移除，避免污染历史和前端展示。

## 如何新增模型 patch

1. 在本目录新增一个独立文件，例如 `some_model_bad_arguments.py`。
2. 文件里实现一个函数，签名固定为：

```python
def patch_xxx(message: dict[str, Any], context: ResponsePatchContext) -> dict[str, Any]:
    ...
```

3. patch 函数输出必须仍然是 OpenAI-compatible assistant message dict：

- 必须返回 `dict[str, Any]`，不需要修改时直接返回原 `message`。
- 建议修改时使用 `patched = dict(message)`，避免意外改动原对象。
- `role` 应保持为 `assistant`。
- 如果生成 `tool_calls`，格式必须是：

```python
{
    "id": "stable_non_empty_id",
    "type": "function",
    "function": {
        "name": "ToolName",
        "arguments": "{\"key\":\"value\"}",
    },
}
```

- `function.arguments` 必须是 JSON object 字符串，后续 runtime 会按 JSON object 解析。
- 如果原 message 已有标准 `tool_calls`，通常不要覆盖。
- 如果从 `content` 中提取出工具调用，应移除对应脏文本，避免污染历史和前端展示。
- 可以保留 `_reasoning`、`_usage`、`_finish_reason` 等内部字段。
- 不要在 patch 中执行工具、访问文件、发事件或做 I/O；patch 只做 response shape 修复。

4. 在 `registry.py` 中注册 patch 函数：

```python
PATCH_FUNCTIONS = {
    "some_model_bad_arguments": patch_xxx,
}
```

5. 在 `MODEL_RESPONSE_PATCH_CONFIG` 中声明模型名和 patch：

```python
{
    "description": "说明这个模型的异常行为",
    "models": ["some-model", "some-provider"],
    "patch": "some_model_bad_arguments",
}
```

`models` 使用小写包含匹配：真实模型名转成小写后，只要包含配置中的任意字符串就会命中。例如模型名 `qwen3.5/proxy` 会命中 `qwen3.5`。

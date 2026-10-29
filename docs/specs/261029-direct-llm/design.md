# 单次 LLM 调用与 PA 标题

Closes #4077；替代 #4075 的标题智能体提示词修补。

现有 PA 为每条输入创建 BA title 会话，只为获得标题与事项判断；现场模型将 JSON 字符串当成普通标题提交，丢失判断字段。改成一次 Chat Completions 请求，工具 schema 直接描述 title/showInActivities，PA 解析 tool_calls，不运行工具或 agent loop。

BA 新增 POST /api/llm/chat/completions，Python 输入沿用 model/messages/tools/tool_choice 等字段，返回 OpenAI ChatCompletion。第一版仅非流式；不提供任意上游 URL、请求头或密钥覆盖。用户必须通过 BA 鉴权并通过现有模型目录可用性检查，配置中的 provider ID 转为上游模型名，凭据与 runner 共享同一解析方法。SDK 通过 client.llm.chat.completions.create 调用。

Python 继续拥有模型目录和密钥存储，端点复用该权威；目录/凭据同步 IO 整体移入线程，网络使用异步客户端。此接口仅一次请求且关闭 SDK 自动重试，不引入 Go→Python→Go 的新往返。上游保留自己的计费，未创建 BA 会话及其执行统计。首版为原生 OpenAI 兼容转发，不复刻 runner 的历史修复、模型推理方言转换或工具执行。

PA 复用现有本地 title 类型记录作为持久队列，ba_id 保持空，process 直接调用 LLM；不部署 title Solution 角色。重启时 pending/sent 记录可重新计算，调用完成或失败结束命令并停止扫光。失败保留临时标题，不按关键词隐藏。重启可重复一次纯标题计算，不影响主任务。旧 BA title 会话不迁移或删除。

LLM 根据上文判断独立事项；规则确认与含新任务的输入通过提示说明区分。服务端仅校验字段和工具名。SDK/PA 测试验证一次调用、不创建 BA 会话、true/false 投影、无效结果及失败回退；Python 测试验证工具参数透传、模型与凭据映射、非流式契约、解析工作离开 event loop。

## 调用示例

Python 可直接使用 OpenAI SDK（base_url 指向 BA 的 /api/llm，api_key 为 BA 用户令牌）：

```python
from openai import AsyncOpenAI
client = AsyncOpenAI(base_url="https://agent.example.com/api/llm", api_key=ba_token)
completion = await client.chat.completions.create(
    model=model_id, messages=messages, tools=tools, tool_choice="required",
)
arguments = completion.choices[0].message.tool_calls[0].function.arguments
```

TypeScript 使用 `client.llm.chat.completions.create({ model, messages, tools, tool_choice: "required" })`；请求形状一致，认证由 BladeClient 提供。model 使用 BA 模型目录 ID，密钥及上游地址由 BA 决定。`stream: true` 返回验证错误，不宣称支持流式或完整 OpenAI API。

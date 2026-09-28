# 对齐 DeepSeek Harness 的 token 速度统计

参考 deepseek-harness commit `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720`：`packages/client/ui-chat/src/client/contract/turn-metrics.ts`、`chat/StatsPills.tsx`。核心公式为同一组已完成样本的 Σ真实输出 token / Σ首个输出到响应完成的秒数。不能按字符估算或平均各请求速率。

## 约定与范围

1. 聊天继续统计当前有效历史的主/子智能体；运营中心继续统计当前节点 sandbox 最近一分钟完成的调用。两者公式相同、范围不同，文案明示范围；不承诺读数相等。
2. 仅成功、有有效 usage 且正解码耗时的请求参与速度。未知返回 null，零输出但有耗时是有效的零速率；失败、取消和未完成请求不参与。
3. 删除浏览器 delta 实时估速及状态维护，保留输入文字的粗略 token 提示。每次 response:done 后使已有会话统计查询失效，事件合批至多触发一次；重放不触发。
4. 缓存字段在 host 共享解析：优先 prompt_tokens_details.cached_tokens，再顶层 cached_tokens，再 prompt_cache_hit_tokens；不相加，明确零与缺失不同。只接受非负整数。

## 数据与时序

OpenAI-compatible 流式客户端在第一个有正文、思考或工具调用的 chunk 记录 monotonic 起点，流读取结束时写 `_stream_duration_ms`（排除连接清理与响应拼装）。同一响应的值进入历史和 payload metrics，core 保留该值；其它 client 继续使用 core 已有的回调计时，不伪造 provider usage。重试每次独立采样。

`llm_call_metrics` 增加 nullable `stream_duration_ms`，Alembic 和 SQLite 初始化补列；SQLite 共享表准备统一走 `prepare_once()`，由 daemon worker 执行，其他 worker 等待。ready 标记对比实际表/索引 schema 指纹，恢复旧库时旧标记失效；旧记录留空，不做历史猜测或回填。它是新计量字段的升级，不引入旧协议兼容层。PayloadRecord 携带该时长，异步 writer 既有线程内入库；不增加 delta 网络请求、tokenizer 或同步 IO。

Go collector 直接读取该列，在自身可丢弃 calls 缓存中保存时长，按完整样本分别汇总 decode tokens / decode ms / samples。卡片和汇总均先加分子分母再相除，删除固定 /60 与空样本填零。Go 不调用 Python。为现存内部缓存补 nullable 列即可，无业务数据回填。

## 消费方

内置 Web SessionStatsBadge 展示“平均生成速度”，不再显示实时估算；运营中心标明“近一分钟平均生成速度”及样本数。agent-client / agent-react 不拥有此统计组件，不新增 SDK 诊断接口。浏览器扩展复用 event-bridge，移除估算不会改变聊天投影。REST 历史与流式完成均落同一份 usage 和时长；回放不以投递时间重新估算。没有修改 daemon 的能力或运行限制。

## 验证与风险

定向测试：文本分片不改变生成速度；缺 usage/耗时不报数；缓存多字段优先级；流式客户端到日志/历史保留同一时长；运营卡片与总计按时长加权、排除失败/未知。旧记录无新时长时运营速度为未知，新请求完成后自然出现。现有会话历史计算公式保留。

应用层观测包含网络传输和响应尾部等待，不声称 GPU 纯解码速率。吞吐不包含模型等待和工具执行，因此不能用于表示系统每墙钟秒产出；原有一分钟输出总量仍保留。

本期不做完整计费系统、provider 全协议归一化、历史回填、部署与 tokenizer 接入。Closes #2868、#2869；一个整体 PR，缓存解析与速度对齐各一个实现 commit。

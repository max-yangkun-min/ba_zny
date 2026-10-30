# 工具调用状态不由业务 JSON 的 error 字段推断

关联 #3333。业务数据可包含误差等合法 error 字段，Go 与 SDK 从结果正文猜失败会让成功调用被标红。两侧共享状态推断移除 JSON error/result.error 启发式，只保留既有取消标记；失败由平台 is_error/_error/error 协议字段决定，pending 仍按协议处理。

Go 共享投影覆盖网关分页历史、流式与回放；SDK 的 inferToolStatus 同时覆盖事件 builder、原始历史与独立分享消费。内置 Web、扩展、嵌入式 SDK 继续使用共享投影，不改各宿主。可信 evidence 仍只读独立协议字段，结果正文内伪造 evidence 仍不成为引用。

本 issue 原记录中的“失败不保留证据”已被 Code Mode 的确认动作审计语义取代：现有 evidence tests 明确失败程序仍保留已完成动作的真实证据，本次保持这一行为。取消调用仍不附加新证据，不重写历史 JSONL，不新增旧协议兼容分支、握手或业务字段约束。

回归以 error=0.25、result.error=预测误差覆盖三个通用工具的 Go/SDK 流式与历史成功状态、同一证据及明确失败状态；保留伪造输出拒绝和取消测试。

Python 录制回放必须同时带回原结果正文和 _error/is_error 状态：执行录制工具后发送的 tool:result:done 不得漏掉原失败标记，否则流式回放与复制的历史不一致。结果索引以 (content, is_error) 成对保留，两种录制形状均覆盖。

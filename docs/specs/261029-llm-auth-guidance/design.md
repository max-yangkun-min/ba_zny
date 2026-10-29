# 模型调用鉴权故障提示（#4106）

prodapp 内部鉴权依赖超时被网关映射成 401，不能据此认定账号令牌过期。5xx 优先按暂时不可用分类，保留现有有界重试；真正 401 不自动重试，提示联系管理员检查，不指导重置令牌。固定密钥只给检查方向，也不武断宣称密钥已过期。

Go 的 SafeProviderErrorMessage 同时用于实时错误与 RunOutcome 持久化，SDK/Web/扩展均消费同一错误事件，不增加前端分支。Python host 的分类和 SessionBoundLLMClient 保持同样的提示。登录鉴权协议不变，不重写历史已保存的消息，不部署。

验证：Go provider 分类、流式重试及非流式共有错误归一化测试；Python normalization 用例。Python 改动仅调整同步字符串判断顺序，没有新增 IO 或协程等待。

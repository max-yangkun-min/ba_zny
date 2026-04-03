# 代码审查结论

## 已修复问题

### 1. fresh session 空历史会清空 ask-user 回答映射

- 问题：`setActiveSession()` 在历史请求返回后，无条件调用 `setAskAnswers(id, askAnswers)`。对于新建 session，首次历史通常为空；如果这条空响应晚于用户完成一次 ask-user 回答返回，就会把内存里的回答映射覆盖成空对象，导致已回答题目丢失回显。
- 修复：仅在真正应用历史消息时同步覆盖 `askAnswers`。fresh session 的空历史响应不再清空现有回答映射。
- 文件：`web/packages/core/src/stores/session-store.ts`

## 审查结果

- Bug：未发现剩余问题
- 安全：未发现注入、XSS、敏感信息泄露问题
- 性能：未发现明显的额外计算、泄漏或 N+1 类问题

# 代码审查结论

## 审查范围

- `core/src/blade_agent/core/engine.py`
- `core/src/blade_agent/core/session.py`
- `tests/test_resume.py`
- `web/apps/web/src/components/session/SessionDetail.tsx`
- `web/apps/web/src/components/session/HistoryDrawer.tsx`
- `web/packages/core/src/api/sessions.ts`
- `web/packages/core/src/api/socket.ts`
- `web/packages/core/src/components/chat/ChatInput.tsx`
- `web/packages/core/src/stores/session-store.ts`

## 发现与处理

### 1. Bug：rewind 返回原始富内容，回填输入框会出现非文本值

- 问题：`ConversationLog.rewind_to()` 直接返回 `message.content`，当历史消息包含图片等多模态内容时，前端回填会拿到数组而不是纯文本，导致输入框回填异常。
- 修复：`rewind_to()` 改为复用 `_extract_text()`，只返回可编辑文本内容。
- 验证：新增 `test_rewind_to_returns_text_only_for_multimodal_message`。

### 2. Bug：当前活跃链节点被整体禁用，无法无确认回退

- 问题：`HistoryDrawer` 将 `active` 节点全部判定为不可点击，导致用户无法在当前活跃链上直接回退到更早节点。
- 修复：恢复活跃链节点点击能力；点击活跃链节点时直接执行 rewind，点击非活跃节点时继续弹出确认框。

## 安全审查

- 未发现本次 diff 新引入的注入、XSS、路径穿越或敏感信息泄露问题。

## 性能审查

- 未发现本次 diff 新引入的明显 N+1、无界内存增长或重复重计算问题。

## 结论

- 上述 2 个逻辑问题已修复。
- 当前 diff 经过审查后，无新增阻塞性 bug、安全漏洞或性能问题。

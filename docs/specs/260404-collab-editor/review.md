# Collab Editor 代码审查

## 已修复问题

### 1. 保存竞态会把后续编辑误判为已保存

- 位置：`web/apps/web/src/components/editor/TextEditor.tsx`、`web/apps/web/src/stores/editor-store.ts`
- 问题：保存请求发送后，如果用户继续编辑同一文件，响应返回时旧实现会直接 `clearDirty()`，把较新的本地内容误标为已保存，并污染 baseline。
- 修复：新增 `completeSave()`，按“服务器已保存内容”更新 baseline；若本地内容在保存期间发生变化，则保留 `isDirty=true`，避免吞掉未保存修改。

### 2. `chat:end` 会错误清空未发送或新生成的 diff

- 位置：`web/apps/web/src/pages/SkillCreatorPage.tsx`、`web/packages/collab-editor/src/stores/co-edit-store.ts`
- 问题：旧实现收到任意同 session 的 `chat:end` 都 `clearDiffs()`，会误删尚未随消息发送的 diff；若发送中同一路径又产生新 diff，也会被一并清空。
- 修复：发送前快照 `sendingDiffs`，`chat:end` 仅清理本次真正发送且内容未变化的 diff，保留未发送或发送后新增的 diff。

### 3. 选区引用会覆盖用户正在编写的草稿

- 位置：`web/apps/web/src/pages/SkillCreatorPage.tsx`、`web/packages/core/src/stores/session-store.ts`、`web/packages/core/src/components/chat/ChatInput.tsx`
- 问题：旧实现复用 `setRewindDraft()` 注入引用，`ChatInput` 会先 `clearContent()`，导致已有输入被整段覆盖。
- 修复：新增 `draftAppends` / `appendDraftText()` 通道，引用内容改为追加到当前输入末尾，不再破坏已有草稿。

## 安全审查

- 未发现当前 diff 中存在注入、XSS 或敏感信息泄露问题。
- diff 附件与引用文本均以普通文本渲染/拼接，未引入 `dangerouslySetInnerHTML` 或 HTML 直出路径。

## 性能审查

- 未发现当前 diff 中存在阻塞性性能问题。
- `co-edit-store` 发送完成后只清理已发送快照，避免因全量重置导致反复重建附件状态。
- 富文本编辑器仍保留大文件源码模式回退，未把大文件强行送入 WYSIWYG 链路。

## 结论

- 本轮审查发现的阻塞问题已修复。
- 目前未发现新的阻塞性 bug、安全漏洞或性能问题。

## 验证

```bash
cd web && pnpm typecheck
cd web && pnpm lint
```

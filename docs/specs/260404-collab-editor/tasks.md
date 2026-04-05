# 实施计划

- [x] 1. 子包脚手架 + CollabEditor 组件 + EditorToolbar
  - 创建 `web/packages/collab-editor/` 子包（package.json、tsconfig.json、src/index.ts）
  - 实现 CollabEditor：文件类型分流（.md → TipTap WYSIWYG，其他 → textarea，>200KB → textarea）
  - 实现 EditorToolbar：H1-H3、加粗/斜体/删除线/代码、列表、引用、水平线、撤销/重做
  - 双模式切换（WYSIWYG ↔ 源码），content prop 防光标跳动
  - pnpm install 验证依赖
  - _需求：需求 1、需求 2_

- [x] 2. Diff 系统：coEditStore + diff 工具 + DiffAttachment + editor-store baseline 扩展
  - `src/utils/diff.ts`：computeFileDiff、serializeDiffsForAgent
  - `src/stores/co-edit-store.ts`：pendingDiffs、diffStatus、pendingQuote、actions
  - `src/components/DiffAttachment.tsx`：pill 列表 + 展开/折叠 diff + isSending 状态
  - 扩展 editor-store：OpenedFile 新增 baseline/conflictBaseline，syncFileContent 同时更新 baseline
  - `src/components/SelectionQuoteButton.tsx`：浮动引用按钮
  - _需求：需求 3、需求 4_

- [x] 3. ChatInput 插槽 + TextEditor 改造 + SkillCreatorPage 集成
  - ChatInput 新增 renderAttachments 插槽 + onBeforeSend 钩子
  - ChatView、CenterPanel 透传新 props
  - TextEditor：textarea → CollabEditor + SelectionQuoteButton + 保存后 diff 计算
  - SkillCreatorPage：连接 coEditStore 到 ChatInput（renderAttachments、onBeforeSend、chat:end 清理、选区引用注入）
  - _需求：需求 3、需求 4、需求 5_

- [ ] 4. 端到端验证 + 修复
  - lint、typecheck 通过
  - 浏览器验证：编辑→保存→diff 附件→发送、选区引用、非 MD 回退、Agent 修改后 baseline 更新
  - 修复发现的问题
  - _需求：全部_

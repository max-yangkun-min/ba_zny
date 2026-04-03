# 实施计划

- [x] 1. 空对话禁止新建：SessionDropdown 禁用逻辑
  - 在 `session-store.ts` 中导出 `_freshSessions` 的 selector
  - 在 `SessionDropdown.tsx` 中读取 `_freshSessions`，当 activeSessionId 在集合中时禁用两处新建按钮
  - _需求：需求 1_

- [x] 2. 新增 SkillMention Tiptap 扩展
  - 创建 `web/packages/core/src/components/chat/extensions/skill-mention.ts`
  - 参照 `file-mention.ts`，定义 `SkillMention` 扩展、`skillMentionSuggestionKey`、attrs（name, description）
  - 配置 `char: "/"`、`deleteTriggerWithBackspace: true`
  - renderText 输出 `/skillName`，renderHTML 输出 `<span class="skill-mention-pill">`
  - _需求：需求 2_

- [x] 3. 新增 SkillCompletionMenu 组件
  - 创建 `web/packages/core/src/components/chat/SkillCompletionMenu.tsx`
  - forwardRef + useImperativeHandle 暴露 onKeyDown（ArrowUp/Down/Enter/Escape）
  - 渲染 skill 列表，显示 `/name` + description
  - 高亮选中项，scrollIntoView
  - _需求：需求 2_

- [x] 4. ChatInput 集成 SkillMention + 移除旧 slash 逻辑
  - 在 useEditor extensions 数组中注册 SkillMention，配置 suggestion（items/command/render）
  - suggestion items 回调：空 query 返回缓存 skills，非空 query 调用 searchSkills + 本地 fallback
  - suggestion render 使用 SkillCompletionMenu + updateSuggestionPosition
  - keydown 中增加 skillMentionSuggestionKey active 检查，防止 Enter 误发送
  - serializeEditorContent 中处理 skillMention 节点类型
  - 发送逻辑中检测 skillMention 节点并调用 transformSlashCommand
  - 删除旧的 slashMatch/showMenu/activeSkill/selectedIndex/handleSelectSkill 相关代码
  - 删除旧 slash 命令菜单 import 和渲染
  - EditorContent class 中添加 skill-mention-pill 样式
  - _需求：需求 2_

- [x] 5. 清理：删除旧 slash 命令菜单组件文件
  - 删除 `web/packages/core/src/components/chat/旧 slash 命令菜单组件文件`
  - 确认无其他文件引用该模块
  - _需求：需求 2_

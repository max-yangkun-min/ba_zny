# 实施计划

本期整体一个 PR，分支 `feat/pa-message-cards`，对应 GitHub issue 见下方各任务。

- [ ] 1. 卡片定义与存储层
  - `shared/cards.ts`：`CardDefinition` / `CardLayout` / `CardField` / `CardAction` 的 zod schema，五种 layout 常量，`validateCard(definition, data)`
  - `server/cards.ts`：`CardStore`，负责 `card_types` / `card_type_versions` / `message_cards` 三张表的建表、增删改查、revision 递增、内置类型重建、`snapshot` 读取
  - 内置五种卡片定义常量（decision / steps / table / metrics / timeline）
  - `Store.reset()` 删除清单加入卡片表
  - _需求：1、3、5、6_

- [ ] 2. `send_user_message` 发布卡片
  - `messages[]` 与顶层新增可选 `card: {type, data}`
  - 查找启用中的类型 → 校验 → 写 `message_cards` 快照；失败降级为文本并把原因写进返回值
  - `shared/types.ts` 的 `UserMessage` 增加 `card`；`store.messages()` 联表投影
  - `messageText()` 支持卡片文本摘要，飞书同步与引用回复只取文本
  - _需求：1、7_

- [ ] 3. 点击动作回流
  - tRPC `answerCard({messageId, actionId})`：身份/归属/未作答/非空文本校验，同一事务写 `response` 并 `queueUserInput`
  - 会话已重置或消息失效返回 `NOT_FOUND`
  - 重复点击不产生第二条输入
  - _需求：2_

- [ ] 4. 前端卡片渲染
  - `web/MessageCard.tsx`：统一外壳 + 五个 layout 组件，动作条、已回执状态、失效提示
  - `App.tsx` 消息分支接入
  - 视觉沿用 `styles.css` 现有语义色与 `.pill`，新增样式集中放 `web/cards.css`
  - _需求：1、2、5_

- [ ] 5. 设置页卡片分组
  - `SettingsPanel` 新增 `cards` 分组与 `CardsPane`
  - 系统卡片四类只读展示、标注不可停用
  - 内置 + 自定义列表：启用开关、编辑（预填对话指令）、删除（仅自定义）
  - tRPC `cards` query + `cardSetEnabled` / `cardDelete` mutation，经 `uiEvents.change` 记录
  - _需求：3、4_

- [ ] 6. 助手侧工具与提示词
  - `card_capabilities` / `card_list` / `card_save` / `card_archive` / `card_delete`（main + worker，assistant 仅可发布）
  - `solution/roles/main/AGENTS.md.j2`、`worker/AGENTS.md.j2` 补充卡片使用时机
  - 检查带行号字符数不超 20000 阈值
  - _需求：6_

- [ ] 7. 验证与整体接线
  - `tests/cards.test.ts`、`tests/cards-publish.test.ts`、`tests/cards-answer.test.ts`、`tests/cards-browser.mjs`
  - 流式与历史双路径一致性断言
  - `pnpm --filter @agent/personal-agent typecheck` / `test` / `build`
  - 真实浏览器走一遍：发布卡片 → 点击 → 刷新 → 停用 → 新建卡片 → 删除
  - _需求：全部_

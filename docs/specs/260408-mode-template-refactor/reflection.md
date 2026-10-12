> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 实现反思

## 本次直接修正的问题

### 1. `entry_type` 虽然已从接口层迁出，但框架公共 API 仍残留

- 问题：`Engine.create_session()`、`SessionManager.create_session()`、`SessionIndex` 仍接受或暴露 `entry_type` 语义，`sessions.__init__` 也继续导出 `SkillEditorEntryType` / `is_skill_editor_entry_type`，等于把旧模型继续暴露给上层。
- 修正：
  - 删除 host 公共 API 中的 `entry_type` / `entry_type_prefix` 参数与导出
  - `SessionInfo` 只保留 `template_id`
  - 数据库仍保留 `entry_type` 列，但改为内部回填字段，不再作为框架接口

### 2. 回滚兼容目标只保留了旧列，没有持续写入旧值

- 问题：新会话按 `template_id` 创建时，SQLite 里的 `entry_type` 列可能为空；一旦回滚到旧版本，旧代码无法识别这些新会话。
- 修正：
  - 新建 session 时，按 `template_id -> legacy entry_type` 映射持续写回旧列
  - 启动时补充一次 `template_id -> entry_type` 的幂等回填，保证旧环境可回滚读取

### 3. Prompt 拼装仍保留“隐式层级”

- 问题：`mode.prompt` 和 `date_reminder` 被塞进 `user_message_injections`，实际 prompt 链路仍然分成 system/user 两段，和“固定顺序拼接”设计不一致；同时 `tool_guidance` 继续作为额外层参与系统提示词，增加理解负担。
- 修正：
  - system prompt 收敛为固定顺序：`base -> template.prompt -> mode.prompt -> skills_summary -> memory -> date_reminder`
  - `auto_search` 只保留为本轮用户消息的临时注入，不再混入 mode/date 约束

### 4. `planning -> executing` 的历史顺序和设计稿相反

- 问题：`switch_mode()` 先写 `mode_change`，再做 `plan_status/planning_summary` 收尾；这和设计稿中“先 finalize，再写 mode_change”相反，也会让历史语义变得别扭。
- 修正：
  - 调整为：先 `finalize_planning()`，再写 `mode_change`
  - 同步修正 `ContextBuilder` 的压缩判定，使 `planning_summary` 无论在退出前还是退出后都能正确压缩规划期消息

### 5. TypeScript 侧的模板/模式 ID 仍然是松散字符串

- 问题：Web 端 `template_id` 仍然以 `string` 传播，`SkillEditorTemplateId` 只在单页本地定义，没形成全局约束。
- 修正：
  - 增加 `TemplateId`、`SkillEditorTemplateId`、`ModeId` 的 TypeScript 字面量联合类型
  - `sessionsApi.createSession()`、`SessionInfo`、`SkillsPage`、`session-store` 改为使用统一类型

## D-01 到 D-07 核对

| 决策 | 结果 | 结论 |
| --- | --- | --- |
| D-01 | Python `StrEnum` 已到位；Web 端原本仍有 `string` 漏口，这次已补成统一字面量联合类型 | 已落实 |
| D-02 | `mode_change` 已成为主链路；原实现的退出顺序与设计不一致，这次已修正 | 已落实 |
| D-03 | 主链路已使用 `template_id`；残留的 `entry_type` 公共接口这次已清掉，仅保留 DB 回滚兼容 | 已落实 |
| D-04 | 原实现仍把 mode/date 放进 user injection，这次已收敛为固定顺序 system prompt | 已落实 |
| D-05 | 工具过滤已集中到 `scoped_registry`，`agent_loop` 无二次 `allowed_tools` 检查 | 已落实 |
| D-06 | `sync_builtin_skills()` 仅在 session 创建时调用，chat 链路不再重复同步 | 已落实 |
| D-07 | Skill Editor 已由 `SessionTemplate` 驱动；残留的 skill-editor 特殊类型导出这次已删除 | 已落实 |

## 结论

这轮实现的主方向是对的，但最容易回潮的点有三个：旧 `entry_type` 语义从公共接口“死而不僵”、prompt 仍通过 transient injection 继续分层、以及 mode 收尾顺序与设计稿脱节。上述问题都已经在本次修正里落到代码和测试中。

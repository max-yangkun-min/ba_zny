# 实施计划

- [ ] 1. 在 `engine.py` 中补齐标题生成辅助函数
  - 增加标题生成系统提示词常量
  - 实现 `_clip_title_source()`、`_normalize_session_title()`、`_fallback_session_title()`
  - 实现 `_generate_session_title()`，输入为第一次用户输入和第一次助手输出
  - _需求：需求 1, 需求 2, 需求 4_

- [ ] 2. 将标题生成接入 `Engine.chat()`
  - 在构建首轮上下文前判断 `should_generate_title = not history and not session_info.intent`
  - 在 `agent_loop()` 成功返回后调用 `_generate_session_title()`
  - 仅当生成出有效标题时调用 `_index.update_intent()`
  - _需求：需求 1, 需求 3, 需求 4_

- [ ] 3. 复用 session 持久化与事件推送链路
  - 通过 `SessionIndex.update_intent()` 写回 SQLite
  - 保证 `socketio_handlers.py` 在 `chat()` 完成后发送带最新 `intent` 的 `session:status`
  - _需求：需求 1, 需求 5_

- [ ] 4. 验证前端标题展示链路
  - 确认 `session-store.ts` 能通过 `updateSessionIntent()` 更新本地会话列表
  - 确认 `SessionListItem.tsx`、`SessionDropdown.tsx`、`GlobalHeader.tsx` 都直接消费 `session.intent`
  - 保留无标题时的占位文案逻辑
  - _需求：需求 5_

- [ ] 5. 编写自动化测试
  - 新增/完善 `tests/test_session_title_generation.py`
  - 覆盖“首轮生成成功”“已有标题不重生成”“标题生成失败 fallback”三条主路径
  - 断言标题 prompt 同时包含第一次用户输入和第一次助手输出
  - _需求：需求 1, 需求 2, 需求 3, 需求 4_

- [ ] 6. 手动验收
  - 启动 Web 端，新建会话并发送第一条消息
  - 验证历史对话栏从“新会话”切换为短标题
  - 验证会话下拉菜单和 Header 标题同步更新
  - _需求：需求 5_

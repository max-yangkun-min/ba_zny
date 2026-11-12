# 实施计划

- [x] 1. 撰写规格说明并建立 GitHub Issue 关联
  - 编写 `requirements.md`、`design.md`、`tasks.md`
  - 关联既有 `#3801`、`#1679` 并创建本期界面升级主跟踪 Issue
  - _需求：需求 1–5_

- [x] 2. 升级 SDK 0ms 乐观发送、三段式流光 Loading、交付文件卡与列宽拖拽
  - `AgentSession.send` 提前挂载乐观消息并支持 `getAppContext` 失败回滚
  - 重构 `ChatLoadingIndicator`（品牌呼吸图标 + `15°` 流光文字 + 实时秒表）
  - 开启并升级 `AssistantTurnBlock` 过程组折叠卡片与 `FileDeliveryCards`（区分新建/更新并与小结产物去重）
  - 新增 `useChatColumnWidth` 与 `ChatPanel` 左右对称拖拽手柄，贯通消息列、队列与输入舱宽度
  - _需求：需求 3、需求 4、需求 5_

- [x] 3. 升级极简胶囊输入舱、精简 `+` 菜单与五态动态主按钮
  - `ChatInput` 外层改为单行极简胶囊（左 `+`、中 `消息`、右语音 + 唯一主按钮），连接器收进 `+` 子菜单
  - 实现单槽五态主按钮（发送、确认弧、空草稿停止、非空草稿排队发送、异常中断一键继续生成）
  - 为未挂载顶栏菜单的独立宿主提供内建会话操作入口兜底
  - _需求：需求 1、需求 4_

- [x] 4. 下线全局三模式、弱化隐藏「轨迹」视图、修复轨迹滚动并打通首页即时发送
  - 下线侧栏与设置中的「极简 / 普通 / 开发者」开关，常开 `setStreamTokens(true)`，新增底栏统计与内置技能显隐偏好
  - 升级右上角 `SessionSettingsMenu`（`···`）统一承接全部会话级操作与「查看执行轨迹」，顶栏按需浮现 `[对话 | 轨迹 ×]`
  - 修复 `DeveloperMessageList` 流式期间手动向上滚动被拉回底部的缺陷，新增悬浮「回到底部」按钮
  - 同步 `HomeInput` 极简胶囊形态，优化 `useCreateSession` 首条消息即时进入会话与乐观上屏体验
  - _需求：需求 1、需求 2、需求 4_

- [x] 5. 跨端验证、提交 PR 并执行 `babysit-pr` 闭环
  - 运行 `agent-client`、`agent-react`、`web` 单元测试、类型检查与生产构建
  - 创建 PR（含完整范围说明、非目标与测试证据）并跟进 CI 与 Codex review
  - _需求：需求 1–5_

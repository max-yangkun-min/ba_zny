# 实施计划

- [x] 1. 扩展前端本地配置模型
  - 在 `FrontendConfig` 中新增 `browserUrl`
  - 更新 `readConfig()` / `writeConfig()` 的归一化与默认值
  - _需求：需求 1_

- [x] 2. 扩展前端配置 store 与设置弹窗
  - 在 `ConfigStore` 中暴露 `browserUrl` 和统一保存能力
  - 在顶部“设置”弹窗中新增“浏览器固定网址”输入项
  - _需求：需求 1_

- [x] 3. 为预览面板增加静默注入能力
  - 在 `UiStore` 中新增 artifact upsert / 按 key 删除能力
  - 保持现有文件预览自动打开行为不变
  - _需求：需求 2, 需求 3_

- [x] 4. 在聊天后自动挂载固定网页标签
  - 在 `RightPanel` 中监听当前会话消息和 `browserUrl`
  - 当条件满足时，向预览区注入固定网址 iframe tab
  - 当网址被清空时移除该标签
  - _需求：需求 2, 需求 3_

- [x] 5. 验证与收尾
  - 扩展前端配置持久化测试
  - 运行相关 pytest 与 web typecheck
  - 根据实际结果回填任务状态
  - _需求：需求 1, 需求 2, 需求 3_

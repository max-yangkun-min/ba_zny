# 实施计划

- [ ] 1. 扩展后端数据模型
  - 为 `prod_solution` 增加 `flow_session_id`、`flow_ai_assist`、`architecture_session_id`、`architecture_ai_assist`、`current_architecture_version`
  - 新增 `prod_solution_architecture` 版本表和索引
  - 保留 `session_id` / `ai_assist` 的读取兼容
  - _需求：1, 3, 4, 7_

- [ ] 2. 实现架构文档模型和校验
  - 增加 `ArchitectureDocument` 数据类
  - 实现节点和边基础校验
  - 实现实线单父约束
  - 实现实线环检测
  - 允许虚线跨层级和多关系
  - _需求：2, 7_

- [ ] 3. 实现架构版本存储能力
  - 获取当前架构
  - 保存架构草稿
  - 发布架构
  - 查询架构版本列表
  - 查询指定架构版本
  - 回滚架构版本
  - 删除架构版本
  - _需求：1, 7_

- [ ] 4. 实现架构 REST API
  - 增加 architecture 系列接口
  - 请求和响应结构对齐 DAG API
  - 错误信息使用业务语言
  - _需求：1, 2, 7_

- [ ] 5. 更新新建拓扑 API 和前端客户端类型
  - `createProdSolution` 支持流程会话和架构会话字段
  - `ProdSolution` 类型增加新字段
  - 增加 `ArchitecturePayload`、`ArchitectureVersion`、`ArchitectureVersionListItem`
  - 增加架构 API client 方法
  - _需求：3, 4_

- [ ] 6. 改造新建拓扑弹窗
  - 增加“自动生成架构(AI辅助)”选项
  - 创建两个独立会话：流程会话和架构会话
  - 附件上传到两个会话
  - 创建拓扑时传两个会话 ID 和两个 AI 辅助开关
  - _需求：3, 4_

- [ ] 7. 抽取流程编辑区域工具条
  - 将图形/文本、历史、发布、校验从页面顶栏移入流程图区域
  - 保持流程现有发布、历史、校验行为
  - _需求：8_

- [ ] 8. 新增架构编辑区域
  - 在架构 tab 读取当前架构
  - 支持图形/文本模式切换
  - 支持架构历史、发布、校验
  - 支持架构历史预览和恢复
  - _需求：5, 7, 8_

- [ ] 9. 实现第一版架构图形编辑器
  - 展示默认根节点
  - 节点菜单支持新增下属
  - 节点菜单支持设置虚线关系
  - 节点菜单支持更改主上级
  - 实线和虚线使用不同视觉样式
  - 不提供拖拽连边
  - _需求：2, 5, 6_

- [ ] 10. 实现架构 AI 辅助
  - 写入 `architecture-spec.md`
  - 架构初始提示要求生成 `/workspace/architecture.json`
  - 使用 `architecture_session_id` 的 `FloatingAgentChat`
  - 监听 `architecture.json` 并同步架构草稿
  - _需求：3, 4, 5_

- [ ] 11. 增加后端测试
  - 覆盖架构初始化
  - 覆盖架构保存、发布、历史、回滚
  - 覆盖架构校验规则
  - 覆盖旧数据兼容
  - _需求：1, 2, 7_

- [ ] 12. 增加前端验证
  - 运行 `pnpm -C web typecheck`
  - 运行 `pnpm -C web lint`
  - 手动验证新建拓扑两个 AI 辅助选项
  - 手动验证流程和架构各自独立编辑、发布、历史和 AI 会话
  - _需求：3, 4, 5, 8_

# 实施计划

- [x] 1. 固定 main 基线并补第二阶段失败测试
  - 记录实现开始时最新 `origin/main` SHA
  - 添加草稿推导、草稿继续和草稿删除测试
  - 添加草稿保存为项目且 Workspace 不变的测试
  - 添加项目根 `AGENTS.md` 跨会话测试
  - 添加任务进度只读边界测试
  - 先确认这些测试在未实现的 main 上按预期失败
  - _用户故事：S1、S5、S6、S7、S8_

- [x] 2. 对齐项目上下文机制
  - PromptBuilder 优先读取 Workspace 根 `AGENTS.md`
  - 兼容旧 `.agents/AGENTS.md`，避免重复注入
  - 增加路径、symlink、大小、编码和优先级测试
  - 校准 `project-management` 对根文件的增量维护说明
  - _用户故事：S6、S7；共同规则：保持现场_

- [x] 3. 建立草稿与项目首页投影
  - 从现有 App Dev Session 与 ProjectSession 关系推导草稿
  - 排除 headless、其他 Solution 和已关联 Project 的 Session
  - 首页展示草稿与项目，支持继续和删除草稿
  - 草稿会话使用软件工厂侧栏、品牌、聊天区和成果面板布局
  - 软件工厂侧栏提供可折叠、可滚动的完整草稿树
  - 保持自然语言输入为最显眼入口
  - 统一 `/projects/new`、`/projects/list` 等入口
  - _用户故事：S1、S5、S6_

- [x] 4. 闭环“保存为项目”
  - 草稿卡片的保存动作向原智能体会话发送业务请求
  - 由 `project-management` 调用现有 Project 创建能力
  - 验证业务名称的新目录、重复调用、路径冲突和失败回滚
  - 保存成功后同步更新 Session、Workspace、首页、侧边栏和文件监听
  - 同时验证 Socket 流式和 REST 历史加载
  - _用户故事：S6_

- [x] 5. 完成项目新会话工作空间选择
  - 检测项目是否被 Git 管理
  - Git 项目创建会话时提供独立分支或直接修改当前项目文件夹选择
  - 用普通用户可理解的文案解释适用人群、PR 合并方式和并行修改风险
  - Git Worktree 创建期间持续展示 10–15 秒加载提示并防止重复操作
  - 非 Git 项目和用户选择本地文件夹时绑定 Project Workspace
  - 实现 Worktree 创建、持久绑定、失败回滚和移除清理
  - 统一项目页与软件工厂侧边栏的加号行为
  - _用户故事：S11；共同规则：用户不维护 Git 细节_

- [x] 6. 收敛项目页默认信息架构
  - `/p/{id}` 默认进入项目对话
  - 保留对话、文件/成果、任务进度和发布
  - Git 从主要导航降级，但保留历史 URL 和能力
  - 保持多会话业务标题、预览、文件和发布能力
  - 不删除旧项目页和旧路由
  - _用户故事：S7、S8；共同规则：用户只决定业务事项_

- [x] 7. 新增只读任务进度投影
  - 复用现有 Task 数据和 Socket 更新
  - 显示业务标题、状态投影、结果摘要和确认需求
  - 保留业务反馈/评论入口
  - 新主界面不提供拖拽状态、AgentConfig、手工启动和技术卡片创建
  - 旧 `AgentBoardPanel` 与五态数据继续保留
  - _用户故事：S8_

- [x] 8. 回归所有正式来源与迁移能力
  - 文件夹原地创建
  - Git clone 成功与失败
  - 模板进入 App Dev Skill 体系
  - ZIP/文件导入
  - 项目导出并重新导入
  - 历史 Project、Task、Session 和书签 URL
  - _用户故事：S2、S3、S4、S9、S10_

- [x] 9. 接入第三阶段所需观测
  - 复用现有结构化日志或事件设施
  - 记录入口、草稿继续、项目保存、任务进度和旧控制面使用
  - 确保不记录 Prompt、路径、代码、仓库地址和直接标识
  - 建立按发布周期汇总的候选删除报告
  - _阶段要求：为第三阶段提供真实使用证据_

- [x] 10. 完成全量和真实全流程验证
  - 运行 Python/Ruff
  - 运行 Go test/vet/build
  - 运行 Web typecheck/lint/test/build
  - 使用 Factory V3 跑一句话、保存项目、项目新会话和后台委派
  - 跑文件夹、Git、模板、导入导出与历史 URL 回归
  - 记录失败、修复和复测证据
  - 验证结果：Python 除外部 BO 凭证集成外 `2549 passed, 150 skipped`；Web typecheck/lint/test/build、Go test/vet/build 全部通过
  - 外部 BO 集成 `tests/test_bo_token_integration.py` 因本机 `127.0.0.1:19000` 返回 401 单独排除，非本次代码失败
  - _用户故事：S1～S10_

- [x] 11. 输出第三阶段候选清单但不删除
  - 列出旧项目表单、手工看板控制、Git 主导航和历史页面候选
  - 为每项记录替代路径、使用数据、兼容依赖和回滚窗口
  - 没有证据的项目保持不动
  - _阶段要求：第二阶段不删除，第三阶段按证据评审_

## Coding Agent 开工前必须输出

1. 最新 `origin/main` SHA。
2. 草稿的推导方式和查询链路。
3. 当前 `blade project create` 与 `/projects/from-session` 的真实语义。
4. Project 新会话的 Workspace 绑定和 `AGENTS.md` 注入链路。
5. 当前项目页、看板、Git、导入导出和模板入口。
6. 计划修改与明确不删除的文件。
7. 流式/历史一致性验证方法。
8. 真实 Factory V3 场景计划。

若计划中出现以下内容，应停止：

- 删除导入导出；
- 删除模板中心；
- drop `agent_board_*` 表；
- 新建 Task 状态机；
- 新增 `blade task` 或 `kanban start`；
- 以大规模删除旧页面作为第二阶段目标。

## 推荐提交信息

```text
feat(factory): 收敛默认体验并支持项目连续工作
```

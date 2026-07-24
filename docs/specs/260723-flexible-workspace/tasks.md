# 软件工厂灵活工作区实施计划

- [x] 1. 建立唯一 workspace_path 与状态目录
  - Session 表与 SessionInfo 增加 workspace_path，创建新 Session 时写入默认 runtime 路径
  - Project 模型、存储和 API 用 workspace_path 取代 dir_path 运行语义
  - SessionManager 注册 Project resolver，提供统一动态工作区读取
  - 将后台任务与会话 Skill 运行副本迁到 `~/.blade/runtime/<session-id>`
  - 更新数据库迁移与路径单元测试
  - _需求：1、2、6_

- [x] 2. 实现动态 cwd、顶级 CD 与持久通知
  - ToolCallContext 和 agent loop 在每次工具调用前动态解析 cwd
  - 新增 CD provider，完成必填参数、Project 拒绝、复制冲突检测、事务回滚
  - 保留 Bash `cwd_reset_note`
  - 增加 workspace_change 历史事件、Python/TypeScript 投影和文件树刷新
  - 覆盖同轮后续工具、后台任务快照与流式/历史一致性测试
  - _需求：2、3、9_

- [x] 3. 解耦聊天、导入与 Project 创建
  - 软件工厂首页直接发送改为只创建 app-dev Session
  - 首页增加单一导入弹窗，支持本地目录与 Git URL
  - 新增本地目录/Git 导入 API，成功后原子创建 Project + 首个 Session
  - CLI 增加 `blade project create <path>` 与 Server from-session API
  - 完成原地登记、复制创建、即时 cwd 切换、workspace_change 和失败回滚
  - Project 删除改为只删平台状态，Session 删除默认保留 Workspace
  - _需求：4、5、6_

- [x] 4. 删除平台内部版本库与 Revision 主流程
  - 穷举并移除 `LocalProjectRepository.for_project` 对隐藏 bare repo 的依赖
  - 移除 ChangeRevision、record/anchor/publish、changes API 与 worker
  - 移除“待确认修改/当前版本”页面、导航、SDK 类型与事件依赖
  - Git 状态与网页编辑直接操作 Project.workspace_path 中的仓库
  - 更新 app-dev/agent_board Skill 与提示文本
  - _需求：5、7、8_

- [x] 5. 实现看板共享目录与 Git worktree 调度
  - 新增实时 Git 能力检查、serial_reason 与 WorkspaceLease
  - 新增 8 位 Base32 short ID、任务分支和 `~/.blade/worktrees` 创建
  - Project 子目录映射到 worktree 对应子目录
  - 任务执行记录 execution_json，完成 error/stop/finally 清理
  - 服务重启时恢复仍有有效登记的任务 worktree，并回收失效登记
  - 主聊天接入共享 WorkspaceLease；Git worktree 任务保持并行
  - _需求：7_

- [x] 6. 实现 submit_result Git 校验与父智能体交接
  - submit_result 支持 validator 失败后继续运行
  - Git 模式校验 clean 并读取 repo_identity、branch、target/base/head、commit_count、diffstat
  - 清理 worktree 和 prune，保留任务分支
  - 共享模式生成 changes_already_applied 与 serial_reason
  - 只向 origin_session_id 交付完整 handoff，不回退到其他会话
  - 看板 UI 仅展示状态和摘要
  - _需求：8、9_

- [x] 7. 完成全量验证与规格对齐
  - 执行 Python、Go、Web lint/typecheck 和相关集成测试
  - 通过 Factory V3 API 与组件测试验证直接聊天、本地导入、Git 导入、创建 Project、CD、看板两种模式
  - 增加默认 Session 工作文件的显式删除勾选，并验证未勾选时始终保留 Workspace
  - 复查 grep 清单，删除残留固定路径、隐藏 repo 和 ChangeRevision 运行调用
  - 同步勾选本计划完成项
  - _需求：1-9_

- [x] 8. 独立对抗性审查、PR 与持续跟进
  - 完成开发测试后调用三个独立智能体，分别审查需求行为、后端并发/数据、前端/测试与简洁性
  - 明确可信内网边界，拒绝无现实收益的安全过度设计
  - 修复有效问题并重复验证
  - 在同一分支创建中文 PR，持续处理 Codex Review 与 CI
  - _需求：1-9_

## 全库影响清单

| 检索项 | 处理原则 |
| --- | --- |
| `ToolCallContext.cwd` | 改为每次工具执行动态解析，Fork 保留创建时快照 |
| `cwd_reset_note` | 保留，恢复目标改为最新 workspace_path |
| `LocalProjectRepository.for_project` | 从运行链路删除；普通 Git 页面改为 workspace Git |
| `ChangeRevision` / `record_revision` / `anchor_revision` / `publish_staged_changes` | 删除业务对象、接口、worker、前端页面和测试 |
| `.agent` | 后台运行状态迁到 `~/.blade/runtime/<session-id>`；用户项目中的 `.agent` 仅视为用户文件 |
| `/root/智能助手工作空间` | 只作为新独立 Session 默认 workspace，不再作为所有 Session 的固定推导 |
| `/root/projects/p-<id>` | 删除；项目路径由用户选择或智能体提供的易读 path 决定 |
| `session_id` 路径拼接 | 文件树、preview、deploy、看板统一改为 workspace resolver |

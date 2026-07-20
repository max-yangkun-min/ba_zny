# 实施计划

- [x] 1. 建立本地 Git 领域服务
  - 新增 host 层 `LocalProjectRepository`
  - 实现 canonical repo 路径、bootstrap、refs、diff、mergeability、fsck、导出和删除
  - bootstrap 对干净且落后的展示工作树执行安全快进
  - 使用 argv 执行 Git并加入项目级锁
  - _需求：1、2、5、6、8_

- [x] 2. 实现 hooks 与持久化物化
  - 安装 pre-receive 和 post-receive hook
  - 创建共享文件 spool marker
  - 实现启动扫描、轮询、dirty 检测和重试
  - 实现项目目录重建
  - _需求：5、6、10_

- [x] 3. 改造项目初始化和生命周期
  - 去掉 Gitea credential/repo/protection bootstrap
  - 支持空目录、非空无 Git 目录和已有 Git 目录
  - 本地导入拒绝项目管理目录及其上级目录
  - 项目重命名、删除、导出适配本地 repo
  - 文件归档导入丢弃缺少 Git 对象支撑的变更事件并重置待评审任务
  - _需求：1、5、9_

- [x] 4. 实现任务 revision 与变更投影
  - task 完成时确定性记录 base/head/revision
  - changes API 按 Agent Board + Git 投影生命周期、可合并性、提交和 diff
  - 用内部 Git ref 锚定 review revision，并在任务分支移动时自动创建下一 revision
  - diff 请求和缓存绑定用户已评审的 revision/head
  - _需求：2、3_

- [x] 5. 实现持久化主智能体合并请求
  - 新增 merge_requested 任务事件和幂等键
  - 实现主会话选择、排队、重启补偿和状态反馈
  - 合并请求校验用户已评审的 revision/head，合并消息携带冻结 head SHA
  - 关闭变更后停止投递历史排队请求并拒绝新请求
  - main 更新后协调任务 done
  - _需求：4、5_

- [x] 6. 实现关闭、恢复和评审事件
  - 关闭前创建 archive ref
  - 关闭操作校验用户已评审的 revision/head
  - 新增 close/restore API
  - 分离 review_comment 与 rework_requested，并保留用户 actor
  - _需求：3、6_

- [x] 7. 改造智能体提示词、Skill 和 CLI
  - bootstrap 改本地 Git
  - 平台在主会话、headless 会话和返工会话启动前幂等准备仓库和固定分支
  - 提示词和 Skill 直接使用已准备工作区，不再要求智能体 clone/fetch
  - 主智能体增加冻结 SHA 校验、评审和合并职责
  - 删除 PR URL/token/Gitea flags 和输出
  - _需求：2、4、9_

- [x] 8. 改造网页文件编辑
  - 网页提交先创建任务
  - 临时 worktree 生成 task 分支提交
  - 展示目录保持 main
  - 存在未暂存跟踪文件时拒绝发布并完整保留现场
  - Git 发布失败时删除临时任务，避免产生孤儿任务
  - _需求：7_

- [x] 9. 改造前端变更体验
  - ProjectChangesPanel 切换 changes API
  - 展示 lifecycle 与 mergeability
  - 合并请求持久状态、关闭和恢复交互
  - 删除 Gitea 创建、设置、链接和 PR 文案
  - 所有内部请求改用 apiFetch
  - _需求：3、4、6、9_

- [x] 10. 删除 Gitea 残留
  - 删除 server client、credential、env 和 route
  - 删除数据字段、store 映射和迁移残留
  - 删除 CLI、SDK、web、Skill、测试和文档引用
  - 重新生成 OpenAPI 类型
  - _需求：9_

- [x] 11. 完成测试与验证
  - 后端单元和集成测试
  - CLI Go tests
  - Web lint、typecheck 和相关组件测试
  - Factory V3 本地 Git 项目生命周期集成测试
  - ruff 和全量 pytest
  - _需求：10_

- [x] 12. 发布和评审
  - 检查 diff 与无用代码
  - 提交中文 commit 并推送功能分支
  - 创建中文 draft PR
  - babysit Codex Review、CI 和冲突直至通过
  - _需求：1-10_

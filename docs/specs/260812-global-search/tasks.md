# 实施计划

- [x] 1. 建立可移植搜索投影
  - **文件**：`host/src/blade_agent/host/db_models.py`、`server/alembic/versions/`、PG portability 测试
  - **做什么**：增加会话级对话投影和文件名投影，SQLite/PG 使用相同普通表语义
  - **完成标准**：SQLite 可自动建表，PG Alembic 无 schema diff，PG 模式不创建 `.sessions.db`
  - **关联决策**：D-01、D-02、D-03、D-04

- [x] 2. 实现 host 搜索索引与查询
  - **文件**：`host/src/blade_agent/host/sessions/search_index.py`、`history.py`/workspace 共享 helper、host 测试
  - **做什么**：按会话聚合可见对话，重建本地文件名清单，实现按用户过滤的标题/正文/文件名子串查询
  - **完成标准**：隐藏内容和目录不入索引，用户隔离正确，SQLite/PG 结果一致
  - **关联决策**：D-01、D-02、D-03、D-04、D-06

- [x] 3. 实现后台重建 runtime 和生命周期接线
  - **文件**：`server/src/blade_agent/server/search_index_runtime.py`、`deps.py`、`app.py`、bridge/workspace watcher/rewind/import/delete 接线及测试
  - **做什么**：建立进程内按会话去重的单 worker 队列，启动补建，聊天终态和工作区变化触发整体重建
  - **完成标准**：启动不阻塞，任务去重，失败不影响主流程，补建状态可查询
  - **关联决策**：D-06、D-08

- [x] 4. 增加全局搜索 API 与 SDK
  - **文件**：`server/src/blade_agent/server/routes/search.py`、`app.py`、`web/packages/agent-client/src/resources/sessions.ts`、公开 API 文档/测试
  - **做什么**：增加 `/api/search` 和 `SessionsResource.searchOwnedContent()`，返回对话/文件联合结果、truncated 和 indexing
  - **完成标准**：参数边界、鉴权、用户隔离通过；内置 Web 不使用原生 fetch
  - **关联决策**：D-04、D-05、D-06、D-09

- [x] 5. 升级桌面 Web 搜索和文件打开
  - **文件**：`SessionSearchDialog.tsx`、会话路由/文件 URL 接线、相关测试
  - **做什么**：复用弹窗外壳，展示对话和文件分组；对话进入正确路由，文件在会话加载后打开既有预览
  - **完成标准**：空输入不请求，普通/Solution 路由正确，文件失败有提示，truncated/indexing 有提示
  - **关联决策**：D-05、D-06、D-07、D-09

- [x] 6. 完成双库、性能和全链路验证
  - **文件**：测试 fixture、benchmark 或测试说明、spec 状态
  - **做什么**：运行相关 Python、PG portability、前端 typecheck/lint/test、browser-extension 构建；验证最大用户普通查询仍远低于阈值
  - **完成标准**：相关测试全绿，流式终态和历史重建一致，没有外部依赖或新环境变量
  - **关联决策**：全部

- [ ] 7. 提交、PR、babysit 和合并
  - **做什么**：按聚焦提交完成 commit、push、创建中文 PR，说明本 PR 不做文件正文/Agent Board/daemon 文件/精确消息定位；持续处理 CI 和 review
  - **完成标准**：所有 review 已处理、CI 通过、无冲突；按用户授权执行 `gh pr merge <PR> --squash`
  - **关联决策**：全部

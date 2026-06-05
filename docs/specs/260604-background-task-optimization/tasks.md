# 实施计划

- [x] 1. 增强 sandbox 后台任务运行协议
  - 统一使用 `.agent/bg_tasks/{task_id}` 记录运行事实
  - 写出 `combined.log`、`status.json`、`heartbeat`、`exitcode`
  - 在 wrapper 可获得时写出 `pid`、`pgid`
  - 让 `SandboxBgTracker` 读取新协议并返回结构化状态
  - _需求：2, 3, 4_

- [x] 2. 保持现有后台执行链路
  - 保留 `CommandRunner.run_background()` 方法签名
  - 保留 `BgBash`、REST API 和完成唤醒链路
  - 不引入新的 Executor 框架
  - _需求：4_

- [x] 3. 新增后台任务公开句柄
  - 新增 `BackgroundTaskHandleStore`
  - 在 `.agent/bg_tasks/index.json` 中保存内部 ID 到公开句柄的映射
  - 由系统生成 `t1/t2/t3`，不让智能体指定句柄
  - _需求：1_

- [x] 4. 增强 Engine 后台任务接口
  - `list_background_tasks()` 返回公开字段
  - `get_background_task_output()` 支持 handle 解析、tail、日志行
  - `stop_background_task()` 支持 handle 解析
  - `debug=true` 时返回内部字段
  - _需求：1, 2, 3_

- [x] 5. 增强 REST API
  - `GET /background-tasks` 支持 `debug`
  - `GET /background-tasks/{task_id}` 支持公开句柄和 `tail`
  - `POST /background-tasks/{task_id}/stop` 支持公开句柄
  - _需求：1, 2, 3_

- [x] 6. 新增 `blade bg` CLI
  - 新增 `blade bg list`
  - 新增 `blade bg status`
  - 新增 `blade bg logs`
  - 新增 `blade bg stop`
  - 支持 `--json` 和 `--tail`
  - 多任务未指定 handle 时返回明确错误
  - _需求：1, 2, 3_

- [x] 7. 修改 `BgBash` 输出
  - 工具输出返回运行状态、描述、cwd 和公开 `handle`
  - 内部 `task_id` 仅保留在 metadata 和事件中
  - 避免默认暴露 `.agent/bg_tasks`、`combined.log`、`status.json`
  - _需求：3, 4_

- [x] 8. 注入 blade CLI 到 sandbox
  - 构建 `cli/dist/blade`
  - Docker sandbox 创建时只读挂载到 `/usr/local/bin/blade`
  - 支持 `BLADE_CLI_PATH` 覆盖
  - 本地二进制缺失时记录 warning
  - _需求：5_

- [x] 9. 修复后台任务完成等待稳定性
  - 修复无输出命令退出后状态不推进的问题
  - 将测试中的固定 sleep 改为等待任务状态
  - _需求：3_

- [x] 10. 更新智能体使用说明
  - 更新 `core/builtin_skills/builtin/blade-cli/SKILL.md`
  - 明确要求使用 `blade bg`
  - 明确不要默认直接读取 `.agent/bg_tasks`
  - _需求：1, 2, 3_

- [x] 11. 补充测试
  - Python 测试覆盖公开 handle、debug 字段、BgBash 输出
  - Go 测试覆盖 `blade bg stop` endpoint
  - 执行 ruff、pytest、go test、make build、pnpm typecheck
  - _需求：1, 2, 3, 4, 5_

- [ ] 12. 后续优化：持久化产品态任务 registry
  - 将后台任务产品态写入 session SQLite
  - 支持服务重启后恢复任务列表和完成通知幂等
  - 保持文件协议作为运行时事实来源
  - _需求：1, 3_

- [ ] 13. 后续优化：统一状态命名
  - 评估是否将 host/local `done` 统一映射为 `succeeded`
  - 对外保留兼容字段，减少调用方判断复杂度
  - _需求：1, 3_

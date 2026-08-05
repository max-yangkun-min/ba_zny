# 实施计划

按可交付用户价值拆分为两个独立 PR，各自 ≤8 变更文件。

## PR 1：builtin 技能在 daemon 可用（需求 1、2、4）

- [x] 1. builtin mount root accessor + 内容指纹
  - `Engine` 暴露只读 `builtin_skills_mount_root`（复用启动时 `prepare_builtin_skill_mount` 铺好的 `workspace/.builtin-skills/`）
  - `builtin_skills_fingerprint()`：对该目录所有文件按「相对路径 + 字节」排序后 sha256，缓存一次
  - 单测：同源两次相等；改一字节即变
  - _需求：1.2, 1.3, 4.3_

- [x] 2. `SkillMeta` 支持 daemon 路径改写
  - 提供以 `blade_home` 生成 `md_path=<blade_home>/.agents/skills/<dir_name>/SKILL.md` 的副本（`dataclasses.replace`，`source_kind` 保持 `container`）
  - 用 `daemon_native_path` 拼接，保证 Windows/POSIX 正确
  - _需求：2.2, 2.4_

- [x] 3. `_prompt_builtin_skills_for_session` 改造
  - daemon 会话：取 `daemon_registry.get(daemon_id).blade_home`；有值→返回改写路径后的 builtin 列表；无值→返回 `[]`（安全降级）
  - 沙盒会话：行为不变
  - 单测：daemon 返回非空且路径正确；离线降级为空；沙盒不变
  - _需求：2.1, 2.2, 2.3, 4.1_

- [x] 4. `_sync_directory` 复用改造
  - 超限错误 `HTTPException(413)` → 普通异常 `DaemonAssetTooLargeError`
  - `materialize_daemon_session_assets` 的 route 调用处 catch 后转 413，保持既有行为
  - _需求：4.4_

- [x] 5. provisioning 模块
  - 新增 `provision_builtin_skills(daemon_id)`：`path_info`+`read_file` 读 `<blade_home>/.agents/skills/.provisioned`；指纹命中→跳过；否则 `_sync_directory(engine.builtin_skills_mount_root → 目标)` + `write_file` 写新指纹
  - `daemon_id` 粒度 `asyncio.Lock` 串行化并发 provisioning
  - 全程 try/except，失败仅告警
  - _需求：1.1, 1.2, 1.3, 1.4, 4.4_

- [x] 6. 握手触发
  - `daemon_websocket_handler` 在发送 `connected` 后 `asyncio.create_task(provision_builtin_skills(daemon_id))`，与 `_recover_daemon_task_runs` 并列
  - _需求：1.1, 1.5_

- [x] 7. provisioning 单测
  - fake registry + 可编排 `send_request` 桩：指纹命中不写；不一致触发 sync+写指纹；RPC 抛错不冒泡、连接存活；并发被 Lock 串行化
  - _需求：1.2, 1.3, 1.4_

## PR 2：安装技能同步到 daemon（需求 3）

- [ ] 8. 会话技能同步回调
  - `_sync_session_skills_to_daemon(session_id)`：非 daemon 空操作；daemon 用 `_daemon_runtime` + `_sync_directory` 把 `sandbox_skill_root(sid)` 推到 `<home>/.blade/runtime/<sid>/skills`
  - _需求：3.1, 3.2, 3.4_

- [ ] 9. 接线 `set_session_skill_sync`
  - 在 `deps.py`（engine 构造 + `set_daemon_deps` 之后）调用 `engine.skill_use_service.set_session_skill_sync(_sync_session_skills_to_daemon)`
  - _需求：3.1_

- [ ] 10. 同步单测
  - 沙盒会话空操作；daemon 会话调用 `_sync_directory` 到正确路径；失败抛 `SkillExecutionError`
  - _需求：3.2, 3.3, 3.4_

## 验证与收尾（两 PR 各自执行）

- [ ] 11. 定向回归
  - `uv run ruff check`、相关 host/server 定向 pytest
  - 手工：连一个真实 daemon，确认 `<blade_home>/.agents/skills/` 落地、daemon 会话 `<available_skills>` 出现 builtin 且 Read 可读；运行中 `blade hub skill install` 后技能文件出现在会话目录
  - _需求：全部_

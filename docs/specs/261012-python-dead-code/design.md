> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# Python 死代码清理

基线：main `d8986c1a4`。本次只删除无调用方代码，不迁移活跃功能。

## 判据

Vulture 只提供候选。逐项核对 Python、Go、SDK、脚本、字符串、导出与测试引用；删除定义后，递归核对失去唯一调用方的私有 helper 和 import。保留仍由协议对照、fixture 或业务回归调用的实现，不靠修改调用方制造死代码。

不把以下内容判为死代码：

- FastAPI / Socket.IO 的装饰器或显式注册入口、命令入口与懒导出。
- ORM 类及字段：它们通过 SQLAlchemy metadata 参与建表和迁移。
- 动态加载的 hook 接口、tokenizer 数据和沙盒脚本。
- 通过 Protocol、provider 或继承契约调用的方法。

删除没有引用的旧 loop、后台唤醒、收尾、Socket.IO bridge、会话查询和业务辅助函数；整个模块只在所有内容均无调用方、且无 import 副作用时删除。既有参数不因函数体未使用而删除，避免改变调用签名。

## 覆盖与验证

核查 REST、Socket.IO 业务桥、startup 恢复、scheduler、Go runner 查询、沙盒/daemon、原生与 replay 入口，以及 CLI/SDK、native 编译和资源路径消费。不新增环境变量、数据库迁移、公开协议或运行环境行为。

使用现有 lint、类型检查、默认 collection、受影响回归和 native 检查验证；不新增“证明已删除”的测试。最终删除清单与实际检查结果随本记录补充。扫描中保留的动态入口不计作未完成删除。

## 删除清单

删除 113 个定义（含嵌套定义）、7 个模块及无引用常量 / 类型别名。下表由基线与最终源码 AST 对照生成。测试生成器只更新旧 helper 的注释引用，fixture 生成行为不变。

| 文件 | 删除定义 / 常量 / 模块 |
|---|---|
| `core/events.py` | `NullEventHandler`、`NullEventHandler.on_event` |
| `core/hooks.py` | `HookRunner.check_chat_start`、`HookRunner.run_llm_request_hooks`、`copy_messages` |
| `core/runtime/types.py` | `ToolCallContext.with_current_cwd` |
| `host/_engine_background.py` | `EngineBackgroundMixin._background_wake_prompt`、`EngineBackgroundMixin._build_background_task_drainer`、`EngineBackgroundMixin._build_background_task_drainer._get_drainer`、`EngineBackgroundMixin.start_background_task` |
| `host/_engine_computer.py` | `EngineComputerMixin.list_sandbox_session_ids` |
| `host/_engine_helpers.py` | `EngineHelperMixin._queue_post_chat_tasks`、`build_loop_turn_id_factory`、`build_loop_turn_id_factory._factory`、`_CHILD_AGENT_ASKUSER_INSTRUCTION` |
| `host/_engine_session_state.py` | `EngineSessionStateMixin.count_console_sessions`、`EngineSessionStateMixin.count_sessions`、`EngineSessionStateMixin.list_console_sessions`、`EngineSessionStateMixin.search_owned_content` |
| `host/_engine_token_count.py` | `EngineTokenCountMixin._build_effective_tools_schema`、`EngineTokenCountMixin.estimate_session_tools_tokens`、`EngineTokenCountMixin.get_session_system_context_tokens`、`EngineTokenCountMixin.get_session_system_prompt_tokens` |
| `host/agent_board/_schema.py` | 整个模块 |
| `host/agent_board/models.py` | `AgentBoardProject.is_session_container` |
| `host/agent_board/store.py` | `AgentBoardStore.delete_task`、`AgentBoardStore.get_by_session_for_user`、`AgentBoardStore.list_session_links` |
| `host/chat_rooms/store.py` | `ChatRoomStore.find_agent_member_by_session` |
| `host/engine.py` | `Engine._session_plugin_runtime_root`、`Engine.append_user_input`、`Engine.list_resumable_sessions`、`Engine.plugin_mcp` |
| `host/execution/bg_store.py` | `BgStore.log_size` |
| `host/fork_resume.py` | `ForkResumeMixin._fork_pause_state_lost_message`、`ForkResumeMixin._lookup_history_entry_id_for_tool_call`、`ForkResumeMixin._lookup_loop_name_for_tool_call` |
| `host/orchestrator/chat_messages.py` | 整个模块 |
| `host/orchestrator/chat_tracing.py` | 整个模块 |
| `host/orchestrator/headless_setup.py` | `HeadlessOutcome`、`_has_err_msg`、`build_headless_exception_result`、`evaluate_headless_outcome`、`make_no_tool_call_retry`、`make_no_tool_call_retry.on_no_tool_call`、`HEADLESS_TERMINAL_TOOLS` |
| `host/orchestrator/plan_progress.py` | `PlanProgressTracker._to_text` |
| `host/orchestrator/tool_registry_setup.py` | `is_skill_tool_runtime` |
| `host/prompting/context_projector.py` | `frozen_contexts`、`strip_internal_context_fields`、`_INTERNAL_DATA_FIELDS` |
| `host/prompting/diagnostics.py` | `assembly_trace_as_dict`、`context_projection_trace_as_dict` |
| `host/resources/flow.py` | `STEP_TYPES` |
| `host/resources/hooks.py` | `EVENTS` |
| `host/resources/mcp_visibility.py` | 整个模块 |
| `host/resources/plugin_config.py` | `CONFIG_SCHEMA_RELATIVE` |
| `host/resources/store.py` | `ResourceStore.clear_plugin_status` |
| `host/sandbox/_docker_browserd.py` | `CHROME_CLI_CONTAINER_PATH` |
| `host/sandbox/_docker_file_daemon.py` | `DockerFileDaemonMixin._daemon_file_suffix` |
| `host/sandbox/docker.py` | `DockerSandboxProvider._find_existing_session_container`、`DockerSandboxProvider.list_alive_session_ids` |
| `host/sandbox/docker_bg.py` | `DockerBackgroundMixin._require_container`、`DockerBackgroundMixin.container_is_alive` |
| `host/sandbox/docker_exec.py` | `DockerExecMixin._fire_and_forget_heartbeat` |
| `host/sandbox/sandbox.py` | `Sandbox.supports_background` |
| `host/sessions/compaction/compactor.py` | `Compactor.archive_large_tool_results` |
| `host/sessions/history.py` | `JsonlHistoryStore.entry_exists`、`JsonlHistoryStore.resolve_message_content`、`SEARCHABLE_MESSAGE_KINDS` |
| `host/sessions/index.py` | `SessionIndex.list_active_persistent`、`SessionIndex.list_resumable`、`SessionIndex.list_shares`、`SessionIndex.mark_headless`、`SessionIndex.run_select`、`SessionIndex.update_template_id`、`SessionIndex.user_plugin_lock_root` |
| `host/sessions/manager.py` | `SessionManager._remove_empty_dir` |
| `host/skills/info.py` | `SkillInfo.get_resource_by_id` |
| `host/skills/loader.py` | `ToolLoader.execute_tool` |
| `host/tool_host/bash.py` | `BashToolProvider._get_background_status` |
| `host/tool_host/skill.py` | `SkillKernel._get_skill_content`、`SkillKernel._skill_ambiguous_error` |
| `host/tool_host/skill_read.py` | `READ_SKILL_RUNTIME_NAME` |
| `server/api_keys.py` | `ApiKeyStore.first_active_plaintext` |
| `server/asr/factory.py` | `ASR_CONFIG_HOTFIX_VERSION` |
| `server/asr/qwen.py` | `QWEN_ASR_HOTFIX_VERSION` |
| `server/auth.py` | `UserDB.ensure_unique_username`、`UserDB.sync_user_profile`、`UserDB.update_avatar` |
| `server/auth_setup.py` | `AuthRefreshBusy.socketio_error`、`extract_socket_token` |
| `server/bridge.py` | `SocketBridge.get_event_frames`、`create_socket_bridge`、`create_socket_bridge._persist_turn_timing`、`create_socket_bridge._session_has_viewers`、`create_socket_bridge._workspace_is_watchable` |
| `server/daemon_store.py` | `PREF_DEFAULT_RUNTIME` |
| `server/oauth/consumer/__init__.py` | 整个模块 |
| `server/oauth/consumer/providers.py` | 整个模块 |
| `server/oauth/consumer/routes.py` | 整个模块 |
| `server/observability.py` | `observe_stage` |
| `server/operations_analytics_scheduler.py` | `NEW_SESSION_GRACE` |
| `server/routes/_agent_board_project_fs.py` | `ResolveDirPath` |
| `server/routes/_agent_board_runtime.py` | `_detect_remote_default_branch`、`_probe_repo_dir`、`_run_git_sync`、`sync_repo_to_dir`、`sync_repo_to_dir.discard_git_dir` |
| `server/routes/_agent_board_uploads.py` | `PROJECT_UPLOAD_SESSION_DIR` |
| `server/routes/_session_file_helpers.py` | `_to_sandbox_path` |
| `server/routes/registry.py` | `_proxy_write`、`_upstream_detail` |
| `server/routes/sessions.py` | `_registered_app_dev_preview_url`、`_unlocatable_entry_error` |
| `server/routes/sessions_helpers.py` | `_session_solution_subset`、`_CONSOLE_RUN_STATES` |
| `server/sdk_version.py` | `INTERNAL_CLIENT_NAME` |
| `server/search_index_runtime.py` | `SearchIndexRuntime.enqueue_sessions`、`SearchIndexRuntime.enqueue_sessions_async`、`SearchIndexRuntime.enqueue_stale_sessions`、`SearchIndexRuntime.enqueue_stale_sessions_async` |
| `server/session_message_queue.py` | `SessionMessageQueueService._schedule_broadcast` |
| `server/socketio_handlers.py` | `_require_session_access`、`_RECENT_PROJECTION_REPLAY_LIMIT` |
| `services/app_publish.py` | `PublishService._owned_workspace`、`PublishService._publish_result`、`PublishService._resolve_app_dir` |
| `services/blade_os_client.py` | `BladeOsClient.resolve_user_id`、`BladeOsClient.resolve_user_id_sync` |

## 保留候选的依据

- `MulticaService = AgentPlatformService` 保留：既有迁移文档明确承诺保留的导入别名；仓库内引用扫描不能推断外部消费者。
- ORM 的 `RoomSubscription`、`PluginInstallationRow`、`PluginConfigurationRow` 保留：SQLAlchemy 元数据是调用方。
- HookContext 的 `call_llm` 和 LlmRequestHook 的 `prepare_llm_request` 保留：动态 hook 上下文 / Protocol 契约。
- `encoding_dsv4.py` 保留：tokenizer 按配置路径加载的第三方资源，不是普通业务模块。
- 路由、Socket.IO handler、Pydantic validator / serializer、CLI `create_app` 等通过注册或启动入口调用，不能按名称引用数删除。
- headless 结果生成、历史 / 模型协议对照、测试用缓存清理、技能 parser 重导出等仍有测试或 fixture 消费。相关测试与断言保持原样。
- 未使用的回调参数仍属于既有签名；未使用的 schema 字段仍属于序列化契约。

## 验证证据

- Ruff 全量源码检查、Pyright core/server：通过（0 errors / warnings）；测试生成器 `node --check` 通过。
- 默认 collection：7379 个测试，0 error；耗时文件格式检查通过，6 个分片并集 / 无重复检查通过（加 1 个串行例外）。没有增删测试、手改耗时基线或改变分片。
- 完整默认离线回归：7012 passed、357 skipped，145.46 秒。沿用 local_check.sh 的 macOS 平台排除和根目录串行例外；另排除两条已在未改动 main `d8986c1a4` 独立复现的复制 `/bin/sleep` 后 SIGKILL 用例，记录在 #3485。首次未排除这两条的完整回归为 7012 passed、357 skipped、2 failed。
- 根目录写入例外单独串行：1 passed。factory / daemon 相关定向回归：118 passed；最后几项无引用私有常量删除再由 Context / Socket.IO / Engine / 协议现有回归复验，164 passed、1 skipped。
- 受影响 native 编译通过，正常 commit hook 对每次 staged 源码再次检查；恢复既有别名后另跑其现有回归。
- 本机没有执行 Linux-only、真实 Docker、真实外部服务和所有 process / e2e 组合；默认跳过项不当作这些场景已通过。未进行部署或发版。

# PR CI 与测试维护量精简（#3263）

## 需求与方案

本项执行 #3263 明确列出的删除判据，不修改产品代码、Go 测试或发版 workflow。测试删除降低维护量；CI 耗时由路径过滤、并行 collection 和扩展 job 合并改善，二者不混为因果。

保留 6 分片、每片 `-n 4 --dist loadfile`、耗时基线检查和集合完整性检查。需要写仓库根目录的 frontend 用例仍显式排除并串行补跑。fast gate 增加既有 `--block-external-network` 选项；不增加 skip、fallback、环境变量或版本校验。

7 次 collection 使用独立 pytest 子进程，在四核 CI runner 上最多并行 4 个，各自写独立临时 JSON；结果按固定分片顺序读取。原有 Counter 对照仍验证遗漏、重复和串行例外，任一子进程错误继续失败，线程池退出后临时目录清理。不缓存 collection，也不改变分片算法。

普通 Python PR 的 validate-python 不安装 Go、不构建 CLI；native ABI 相关改动仍执行这两步，私有依赖准备使用同一条件。`pyproject.toml` 与 `uv.lock` 留在 native 过滤器；只移除正文指定的 workflow、hook、local_check 和 builtin skill 路径。

扩展构建及离线测试并入 validate-web；`browser-extension/**` 扩展该路径过滤，`pnpm -r typecheck` 覆盖扩展类型检查。ci 汇总依赖同步移除旧 job，不新增 PR job。Go 三处 cross-compile 继续保留。

已有 PG portability 步骤增加 lifecycle/owned settlement 的 `[pg]` 参数化用例；既有测试 URL 显式选择仓库已安装的 psycopg 驱动，避免 SQLAlchemy 默认加载未安装的 psycopg2。其余 process 测试每周一 UTC 03:00 在 scheduled-slow workflow 执行，保留手动触发用于首次验证；该 job 不设 continue-on-error，失败保持 Actions failure 并使用仓库已有通知机制。跨语言 Context、turns 定位、加密互通和 Go fixture 对照仍留在 PR 门禁。

## 行为覆盖承接

- 技能来源 10 个行为测试迁入 `test_skill_registry_stages.py`，保留旧快照、显式 Hub 下载目标、Hub 失败、当前用户目录、builtin 准备和刷新行为；删除其中的符号缺失断言。
- 旧 quick scenario 行保留迁入 `test_server_db_legacy_repair.py`，只移除路由不存在断言。坏配置导入预览迁入 `test_session_export.py`。
- SKILL.md Read 阈值用例迁入 `test_skill_md_validation.py`，算法和阈值不变。
- AssistantTurnBlock 迁入 `tests/chat/AssistantTurnBlock.test.tsx`，删除 6 条同名重复用例，其余保留。客户端、agent-react 和内置 Web 聊天行为测试保留。
- Go 空壳删除后真实实现测试仍由 validate-ba 的 `go test ./...` 执行；不增加证明代码不存在的测试。

## 删除文件判据

| 删除文件 | 判据与覆盖承接 |
|---|---|
| tests/test_retired_skill_sources.py | A1；10 个行为测试迁走，符号不存在断言删除 |
| tests/test_quick_scenario_retirement.py | A1；旧行与导入预览迁走，路由不存在断言删除 |
| host/tests/test_retired_runtime_context.py | A1；退役 Python writer，真实 Go writer 测试仍保留 |
| tests/test_app_dev_solution_policy.py | A2；文案/形状断言删除，Read 阈值迁走 |
| tests/test_sandbox_matplotlib_config.py | A2；形状断言 |
| tests/test_dockerfile_web_workspace.py | A2；构建文件形状断言 |
| tests/test_test_duration_tools.py | A3；测试工具自测 |
| tests/test_export_go_fixtures.py | A3；夹具导出工具自测，实际跨语言夹具对照保留 |
| tests/test_sandbox_io_diagnostics.py | A3；诊断脚本自测 |
| tests/test_http_access.py | A3；运维脚本自测 |
| tests/test_orchestrator_compaction_retry.py | A4；Go 空壳 |
| tests/test_core_loop_plan_review.py | A4；Go 空壳 |
| tests/test_compaction_abort.py | A4；Go 空壳 |
| tests/test_core_loop_pause.py | A4；Go 空壳 |
| tests/test_orchestrator_compaction.py | A4；现有 4 条均为 Go 空壳，清理后无 Python 行为用例 |
| tests/test_sandbox_local_background.py | A5；run_nonce 接口已变，PR CI 未运行的坏测试 |
| host/tests/test_prompt_context_legacy_fixtures.py | A5；退役夹具与现 Context 不符，产品历史读取保持原样 |
| web/apps/web/tests/queue-panel-gutter.test.ts | A2；源码形状断言 |
| web/e2e-baseline/unit/report.test.mjs | A3；不进 CI 的工具自测 |
| web/e2e-baseline/unit/sample-account.test.mjs | A3；不进 CI 的工具自测 |
| web/e2e-baseline/unit/sample-checkpoints.test.mjs | A3；不进 CI 的工具自测 |
| web/e2e-baseline/unit/sample-redact.test.mjs | A3；不进 CI 的工具自测 |
| web/e2e-baseline/unit/snapshot-cursor.test.mjs | A3；不进 CI 的工具自测 |
| web/packages/agent-react/tests/assistant-turn-block.test.tsx | B4；迁移保留行为，6 条同名重复删除 |

## 与 issue 计数的漂移

main 900fa70df 实际有 84 个 Go 空壳函数（issue 预计 83）：`test_orchestrator_compaction.py` 有 4 条而非 3 条。`test_global_workflow_skills.py` 的文案/形状测试是 6 条而非预计 5 条；materialize 与 staging 恢复行为保留。按正文的明确删除判据核对实际内容，不为预计条数保留空壳。

## 失败与恢复边界

不修改产品行为和恢复逻辑。collection 失败不发布成功结果，定时 process 失败不静默跳过。独立回滚本 PR 可恢复原有测试和 CI 配置；后续 #3268/#3270 对共享扫描/定时 workflow 的变更需要一并核对。未覆盖的环境组合及真实 CI/定时结果在 PR 证据表记录。

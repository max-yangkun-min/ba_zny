# R15：查询服务窄依赖与项目标题组合注入

关联：#3255；Related to #3240。

## 设计与边界

- RuntimeQueryServices 不再接收 Engine，不再复制 Engine 私有 Any 字段。必需项是 SessionManager、ToolRegistry、PromptBuilder 和只读 RuntimeQueryConfig；其余是实际使用的领域来源及按 session_id 调用的回调。
- 配置在每次取得查询服务时捕获：默认模型、最大轮数、压缩比和计划模型。查询不再持有 LLM 客户端。用户档案合并为一个读取回调，技能源根由已提供的 SessionManager 取得。
- server/deps 组合根注入 ProjectTitleCallbacks。Host 在工作线程读取项目状态和提交标题，不反向导入 server.deps，也不读取 server 全局 store。
- 标题生成仅用于 app-dev 的空标题；落地继续使用 update_name_if_matches(expected_name="")，生成途中用户命名或另一 worker 已命名时 CAS 返回空，不覆盖用户名字。
- 说明读取继续通过 _instruction_runtime_for_session(session_id) → runtime_for_session(session_id)，AGENTS.md 回调沿用其 session_id 绑定入口。没有增加由路径推断身份的调用；generation/closing 检查未改变。

## 覆盖面

调用者为 Engine.runtime_services 与 internal_runner 的根运行、子运行、Context 原子、凭据和工具环境查询。REST/Socket 接口、启动恢复及后台标题收尾共享原有业务入口，没有协议字段变动。server 的 runner_finalization 仍只生成可重试结果，由 Go Finalizer 写入，本项不改其所有权。

独立测试不需要构造 Engine 私有属性集合：查询配置、档案线程与 session_id 传递直接提供领域依赖。标题测试使用真实 SQLite AgentBoardStore，覆盖缺失项目、空标题、已有标题、跨 store 竞争 CAS 和只更新一次；另测 Host 对注入回调的 app-dev 筛选与线程卸载。

## 非目标与并行集成

不重写 12 个 mixin，不加 getter 层，不做全仓 session binding 迁移，不修改共享 CI。R08 同时删除旧 skill_source_paths/download_cache_path 参数及旧源挂载；合并保留这些删除。本项只在 Engine 参数尾部加入标题回调，server 仅把项目 store 构造提前到 Engine 前并传入回调。

## 验证

- ruff 与 git diff --check 通过；AST 扫描确认 Host 的 server.deps 导入为 0。
- 本项 8 个独立测试通过；查询/引擎/工具环境相关测试 118 passed、2 skipped，3 个旧断言 deselected；未筛选运行明确为 117 passed、2 skipped、3 failed（随后追加一个身份守卫测试）。
- execution/generation 回归 57 passed、6 skipped。
- 三个 child_spec.context_messages 旧断言由父任务按 R09 的 frozen atoms/Go 投影契约修正，不恢复已退役字段；筛选测试不能替代父任务的最终完整回归。
- Go 使用真实工具链、共享缓存与已按 Git blob hash 校验的 blade-oauth v0.4.22 源码，在仓库外临时 workspace 中替换依赖；结果见实现报告。

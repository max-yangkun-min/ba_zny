# 实施计划

> 先完成文档确认，再分垂直切片实现。决策编号 D-XX 与需求编号引用 [requirements.md](./requirements.md)，技术边界见 [design.md](./design.md)。

- [x] 1. Solution manifest 增加 BizRole 解析与 default role 兼容
  - **文件**: `host/src/blade_agent/host/solutions/`
  - **做什么**: 扩展 Solution manifest 解析，支持 roles 列表；未声明 roles 时自动生成 `default` BizRole。
  - **完成标准**: 多 role、重复 id、缺字段、旧 Solution 兼容都有单元测试。
  - _需求：1_

- [x] 2. admin 本地模型与判断规则
  - **文件**: `server/src/blade_agent/server/auth.py`、相关 deps/routes/tests
  - **做什么**: 增加本地 admin 表和判断逻辑，支持 env 命中、首个用户 bootstrap、manual admin。
  - **完成标准**: 覆盖 env、bootstrap、manual、禁止删除最后一个 admin 的测试。
  - _需求：4_

- [x] 3. 用户 BizRole 白名单存储与 admin API
  - **文件**: server routes、UserDB、测试
  - **做什么**: 增加 `user_id + solution_id -> allowed_biz_role_ids` 存储和 admin 配置 API。
  - **完成标准**: admin 可读写白名单；非 admin 被拒绝；白名单 role 必须来自目标 Solution。
  - _需求：5, 6_

- [x] 4. 创建 Session 时选择 BizRole 并生成 SessionSetup
  - **文件**: `host/src/blade_agent/host/sessions/`、`server/src/blade_agent/server/routes/sessions.py`
  - **做什么**: 扩展创建 Session 入参，校验当前用户可选 BizRole，解析 RoleSetup，生成 SessionSetup 快照并绑定 Session。
  - **完成标准**: 单 role 自动选择；多 role 缺少 `biz_role_id` 返回需要选择；无权限 role 创建失败；已有 Session 使用快照运行。
  - _需求：2, 3, 6_

- [x] 5. 前端创建 Session 的 BizRole 选择流程
  - **文件**: `web/apps/web/`、`web/packages/core/src/api/`
  - **做什么**: 在 Solution 创建入口增加 BizRole 选择；只有一个可选 BizRole 时跳过选择 UI。
  - **完成标准**: 用户能从 Solution 进入，按可选 BizRole 创建 Session；前端 typecheck/lint 通过。
  - _需求：3, 6_

- [ ] 6. 文档、回归验证与边界检查
  - **做什么**: 更新相关开发文档，验证 Casdoor/skill_registry 边界未被污染，运行后端测试和前端检查。
  - **完成标准**: `uv run pytest`、相关 ruff、`cd web && pnpm typecheck && pnpm lint` 通过。
  - **当前状态**: BizRole 相关后端测试、ruff、前端 typecheck/lint 已通过；全量 `uv run pytest -q` 仍有既有模块漂移失败，需单独收敛。
  - _需求：7_

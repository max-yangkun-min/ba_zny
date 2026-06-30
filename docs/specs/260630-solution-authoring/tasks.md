# 实施计划

> 落地后按「校验归 registry、blade-agent 只做薄代理」收敛（见 design 顶部实现修订）。
> 原稿的「本地校验 / `blade solution validate` / host `validate_solution`」三项已废弃。

- [x] 1. 编写 `solution-dev` 引导技能
  - 新建 `host/.../solutions/builtin/app-dev/skills/solution-dev/SKILL.md`，基于 registry schema 覆盖目录契约/字段/提示词/发布流程（含最小 Solution 范例全文）
  - 在 `host/.../app-dev/roles/default/role.yaml` 的 `local_skills` 末尾追加 `solution-dev`
  - 提示词长度限制用「词数」，文案用业务语言
  - _需求：1_

- [x] 2. host 侧打包 `publish_sync.py`
  - 新建 `host/.../solutions/publish_sync.py`：`pack_solution_archive`（剔 `.env`/`.git`/缓存，zip 顶层即 solution.yaml 层）、`read_solution_id`（默认发布名）、`collect_solution_files`
  - **不做 schema 校验**（归 registry，避免重复实现）
  - 单测：zip 结构 / 敏感文件剔除 / 非 solution 目录报错 / posix 相对路径
  - _需求：3.3, 3.4, 安全_

- [x] 3. 发布端点（薄代理）+ CLI `blade solution publish`
  - 新建 `server/.../routes/solution_publish.py`：`POST /api/sessions/{id}/solution-publish`（所有权校验 → 定位沙盒目录 → 打包 → 附用户 registry PAT 转发 registry `POST /api/solutions/{org}/{name}` → 原样透传 registry 校验/错误），挂到 `app.py`
  - 新建 `cli/internal/cmd/solution.go`：`solution publish --org <org> [--name] [--overwrite] [path]`，`root.go` 注册
  - 单测：CLI 请求体/退出码/`--org` 必填/`BLADE_SESSION_ID` 必需
  - _需求：2.1, 2.2, 2.6, 3.1, 3.2, 3.6, 4.1, 4.2_

- [x] 4. 验证
  - host 单测 5 passed、CLI go test ok、ruff 全绿、`create_app()` 路由注册 OK、app-dev solution 正常加载且含 `solution-dev`、行数 <1500
  - registry 上传接口已确认存在（`skill_registry` 的 `POST /api/solutions/{org}/{name}`，含权威校验），无需外部对齐
  - 待手测闭环：`blade skill use solution-dev` → 写最小 solution → `blade solution publish` → `/open-solution?id=org/name` 拉回运行

## 验收口径

- 智能体在 `app-dev` 会话内可完成「读规范 → 写 Solution → 发布 → 被 /open-solution 拉回运行」闭环。
- 校验唯一权威是 registry 上传接口；blade-agent 不重复实现校验，仅薄代理。
- 不新增独立 solution、不改 `software_factory`；提示词不内联进 manifest。

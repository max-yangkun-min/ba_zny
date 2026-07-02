# 实施计划

> 落地后两处简化（见 design 顶部实现修订）：① 校验归 registry，删本地校验/`validate` 命令；
> ② 不写 bespoke 端点，CLI 自己打包 + 走通用 registry 透传，删 `solution_publish.py` 与
> `publish_sync.py`。

- [x] 1. 编写 `solution_dev_guide` 引导技能
  - 新建 `host/.../solutions/builtin/app-dev/skills/solution_dev_guide/SKILL.md`，基于 registry schema 覆盖目录契约/字段/提示词/发布流程（含最小 Solution 范例全文）
  - 在 `host/.../app-dev/roles/default/role.yaml` 的 `local_skills` 末尾追加 `solution_dev_guide`
  - 提示词长度限制用「词数」，文案用业务语言
  - _需求：1_

- [x] 2. CLI 打包 + 发布命令 `blade solution publish`
  - `cli/internal/cmd/solution.go`：`publish --org <org> [--name] [--overwrite] [path]`，Go `archive/zip` 本地打包（剔 `.env`/`.git`/缓存，顶层即 solution.yaml 层），名缺省取目录名
  - `cli/internal/client/client.go`：新增 `PostMultipart`（按请求放宽超时）
  - `root.go` 注册命令组
  - 单测：multipart 路径/zip 内容/排除 `.env`/`--org` 必填/非 solution 目录报错
  - _需求：2.1, 2.2, 2.6, 3.1, 3.4, 4.1, 4.2, 安全_

- [x] 3. registry 透传端点
  - `server/.../routes/registry.py` 新增 `POST /api/registry/solutions/{org}/{name}`：收 multipart zip → 带用户 registry token 转发 registry `POST /api/solutions/{org}/{name}` → 原样透传响应/校验错误（与既有 `_proxy` GET 透传同源）
  - _需求：3.1, 3.2, 3.6_

- [x] 4. 验证
  - CLI go test ok、ruff 全绿、`create_app()` 路由注册 OK、app-dev solution 正常加载且含 `solution_dev_guide`、无残留引用
  - registry 上传接口已确认存在（`skill_registry` 的 `POST /api/solutions/{org}/{name}`，含权威校验）
  - 待手测闭环：`blade skill use solution_dev_guide` → 写最小 solution → `blade solution publish` → `/open-solution?id=org/name` 拉回运行

## 验收口径

- 智能体在 `app-dev` 会话内可完成「读规范 → 写 Solution → 发布 → 被 /open-solution 拉回运行」闭环。
- 校验唯一权威是 registry 上传接口；blade-agent 不重复实现校验。
- 发布走 CLI 打包 + 通用 registry 透传，与 `blade skill orgs`/`blade resource` 同一模式，无 bespoke 端点。
- 不新增独立 solution、不改 `software_factory`；提示词不内联进 manifest。

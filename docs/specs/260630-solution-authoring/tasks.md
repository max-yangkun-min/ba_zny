# 实施计划

> 顺序建议：先做能立刻自测的本地能力（技能 + 校验），再做依赖 registry 的发布上传。

- [ ] 1. 编写 `solution-dev` 引导技能
  - 新建 `host/.../solutions/builtin/app-dev/skills/solution-dev/SKILL.md`，覆盖 design §3.1 的 9 个小节（含最小 Solution 范例全文）
  - 在 `host/.../app-dev/roles/default/role.yaml` 的 `local_skills` 末尾追加 `solution-dev`
  - 提示词长度限制一律用「词数」，文案用业务语言
  - 本地验证：在 app-dev 会话内 `blade skill use solution-dev` 能返回全文
  - _需求：1_

- [ ] 2. host 侧本地校验 `validate_solution`
  - 在 `engine.py` 新增 `validate_solution(session_id, path)`，定位目录 → 调 `manifest.load_manifest` 校验 `solution.yaml` 与各 `role.yaml`
  - 校验错误结构化为 `{file, message}` 列表
  - 单测：合法/缺字段/非法枚举/缺 role.yaml 的定位
  - _需求：2.4, 3.3_

- [ ] 3. 后端校验端点 + CLI `blade solution validate`
  - `server/.../routes/solutions.py` 新增 `POST /api/sessions/{id}/solution:validate`（所有权校验，调 `engine.validate_solution`）
  - 新建 `cli/internal/cmd/solution.go`，实现 `solution validate [path]`，`root.go` 注册命令组
  - `solution_test.go`：前置检查、退出码、`--json/--jq`
  - _需求：2.3, 2.4, 2.5, 3.2_

- [ ] 4. host 侧打包 `pack_solution_archive`
  - 新建 `host/.../solutions/publish_sync.py`（与 `remote_sync.py` 对称，避免单文件超 1500 行）
  - 实现：`load_manifest` 校验 → 收集目录 → 剔敏感文件（`.env`/凭证/`.git`）→ 防 `../` 越界 → zip（顶层即 solution.yaml 所在目录）
  - 单测：合法→zip 结构正确；非法→`RemoteSolutionError` 带定位；敏感文件被剔；越界被拒
  - _需求：3.3, 3.4, 安全_

- [ ] 5. registry 上传接口对齐（外部依赖）
  - 与 registry/ClawHub 团队确认上传接口：路径、鉴权（X-Service-Token vs 用户 PAT）、`name` 来源（manifest `id`?）、覆盖/版本语义、组织权限门禁
  - 在 `publish_sync.py` 实现 `upload_solution_archive`（mock 可联调）
  - _需求：3.4, 3.5, 4.3_

- [ ] 6. 发布端点 + CLI `blade solution publish`
  - `engine.py` 新增 `publish_solution(session_id, org, path)`：定位 → `pack_solution_archive` → `upload_solution_archive` → 返回 `{registry_id, open_url}`
  - `server/.../routes/solutions.py` 新增 `POST /api/sessions/{id}/solution-publish`（所有权校验；校验失败 422 带定位；registry 鉴权错映射 4xx 并透传原因）
  - `solution.go` 实现 `solution publish --org <org> [path]`（前置检查、长超时、文本+`--json/--jq` 渲染）
  - 默认目录定位约定 `<workspace>/solutions/<id>/`（design §3.4），歧义报输入错误
  - 单测：CLI 请求体/退出码；host 发布流程（mock 上传）
  - _需求：2.1, 2.2, 2.6, 3.1, 3.2, 3.6_

- [ ] 7. 闭环验证与文档
  - 手测：`blade skill use solution-dev` → 写最小 solution → `blade solution validate` → `blade solution publish` → `/open-solution?id=org/name` 拉回运行
  - 确认 `blade docs gen-skill` 已把 `solution` 命令矩阵写进容器内 `blade-cli/SKILL.md`
  - 跑 `uv run pytest`、`cd cli && make test`、CI 行数检查
  - _需求：4.1, 4.2_

## 验收口径

- 智能体在 `app-dev` 会话内可独立完成「读规范 → 写 Solution → 本地校验 → 发布 → 被 /open-solution 拉回运行」全闭环。
- 不新增独立 solution、不改 `software_factory`；提示词不内联进 manifest。
- 发布端与下载端打包结构对称，复用同一套 `load_manifest` 校验。

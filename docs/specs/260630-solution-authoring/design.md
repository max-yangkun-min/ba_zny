# 技术设计文档

> **实现修订（2026-08-18，以本节为准）**：发布与编写期校验是两条独立边界：
>
> 1. **编写期校验由当前 Blade Agent Server 完成**：`blade skill validate [path]` 与
>    `blade solution validate [path]` 只发送 session ID 和 workspace-relative path；Server
>    在 session ownership 与路径边界内直接读取工作区，分别复用 Skill 发布/MCP 解析和
>    Solution 严格加载器。默认目录是 `skill_data/` 与 `solution_name/`，不打 zip、不上传文件、
>    不模拟发布限制。
> 2. **发布时 registry 仍做最终包校验**：`skill_registry` 上传接口
>    `POST /api/solutions/{org}/{name}` 继续运行 `validate_solution_files`；编写期通过不代表
>    跳过发布边界。
> 3. **Solution 发布不写 bespoke 端点，CLI 自己打包 + 走通用 registry 透传**：CLI 在沙盒里，
>    由它打 zip；blade-agent 已有通用透传 `routes/registry.py`（`blade skill orgs`/`blade resource`
>    都走它，带用户 registry token 转发）。本功能复用同一模式：新增一条 `POST
>    /api/registry/solutions/{org}/{name}` 透传，CLI 把 zip multipart 上去即可。**不再有**
>    `routes/solution_publish.py` 与 `host/solutions/publish_sync.py`。
>
> 下文凡涉及旧的 validate 数据流、bespoke solution-publish 端点或 host 打包模块，均以本修订为准。

## 1. 架构概览

本设计把「skill 编写 + 发布」范式对称复制到 Solution 层。三个改动点分布在三个模块：

```
app-dev solution (host)        →  新增 local skill: solution_dev_guide/SKILL.md   —— 编写规范（智能体读）
blade CLI (cli, Go)            →  新增 solution publish：本地打 zip → 传给 registry 透传
server (registry passthrough)  →  routes/registry.py 加 POST /api/registry/solutions/{org}/{name}
registry (外部)                →  已有 POST /api/solutions/{org}/{name}（权威校验 + 建 Gitea repo）
```

数据流（编写 → 发布 → 分发 → 运行）：

```
[app-dev 会话内]
  agent: blade skill use solution_dev_guide          # 读编写规范
  agent: 在工作区写出 <solution>/ 目录
  agent: blade solution validate <solution>    # 本地 manifest 校验（不联网）
  agent: blade solution publish --org <org>     # 发布
        → POST /api/sessions/{id}/solution-publish {org, path}
        → host: load_manifest 校验 → 打 zip（剥顶层目录/防越界/剔敏感文件）
        → PUT/POST {registry}/api/solutions/{org}/{name}/upload  (X-Service-Token)
        → 返回 {registry_id: "org/name", open_url}
[其他用户]
  /open-solution?id=org/name
        → POST /api/solutions/ensure-from-registry
        → engine.ensure_solution_from_registry → remote_sync.download_and_unpack
        → reload_solution_registry → 创建会话运行
```

发布端（本设计新增）与下载端（`remote_sync.py` 已有）是一对**镜像**：下载端 `fetch_solution_archive` + `_unpack_zip` + `load_manifest`，发布端做反向的 `pack_zip` + `upload`，校验复用同一套 `manifest.load_manifest`。

## 2. 技术栈与选型

- 编写规范：纯 Markdown `SKILL.md`，复用现有 `local_skills` 机制（`skill_sync.sync_solution_skills` 会自动拷进会话快照），无需新增任何加载逻辑。
- CLI：Go + cobra，新增 `cli/internal/cmd/solution.go`，照搬 `skill.go` 的 publish 实现（`PostWithTimeout` + `format.Render`）。
- 后端：FastAPI 路由 + host 侧打包/上传函数，复用 `remote_sync.py` 的 `_service_token()` / `parse_registry_id` / zip 处理工具，新增对称的 `pack_and_upload`。
- 校验：`host/.../solutions/manifest.py` 的 `load_manifest`，发布端与 `validate` 命令共用。

## 3. 详细设计

### 3.1 solution_dev_guide 引导技能（需求 1）

落位：`host/src/blade_agent/host/solutions/builtin/app-dev/skills/solution_dev_guide/SKILL.md`

挂载：在 `host/.../app-dev/roles/default/role.yaml` 的 `local_skills` 末尾追加 `solution_dev_guide`。

`SKILL.md` 内容结构（要点，正文用业务语言、面向智能体）：

1. **什么时候用**：用户要「做一个新的解决方案 / 新的工作模式 / 一类可复用的任务流程」时。
2. **Solution 是什么**：一个目录包，决定一个会话的初始提示词、初始模式、内嵌技能、布局。区分 Solution（做工具本身）与 app（用 app-dev 做一个应用）。
3. **目录契约**（给出最小可用骨架）：
   ```
   <id>/
     solution.yaml
     roles/
       default/
         role.yaml
         AGENTS.md.j2
         init/run.sh        # 可选
     skills/                # 可选，放 local_skills
       <skill_id>/SKILL.md
   ```
4. **solution.yaml 字段表**：`id` / `name` / `manifest_version: 3` / `version` / `description` / `layout_type`（枚举 `default|skill-editor|blade-coa|chat-preview|chat-only|solution-app`）/ `initial_mode`（`planning|executing`）/ `initial_message` / `skill_tools_enabled` / `roles`（v3 为角色 id 字符串数组）/ `data`（业务自定义）。
5. **role.yaml 字段表**：`id` / `name` / `version` / `description` / `layout_type` / `initial_mode` / `initial_message` / `local_skills` / `imported_skills` / `private_skills_enabled`。
6. **提示词规范**：必须写在 `AGENTS.md.j2`；**禁止**在 manifest 内联 `system_prompt:`（会被拒）；Jinja2 用 `StrictUndefined`、禁用 `{% include/extends/from/import %}`；可用变量 `workspace_dir` / `current_date` / `user` / `session` / `solution` / `mode` / `sandbox.ports`。
7. **技能引用**：`local_skills` → 放 `<id>/skills/<skill_id>/`；`imported_skills` → 引用 registry 已注册技能。给出何时用哪个。
8. **校验与发布流程**：`blade solution validate <dir>` → 修正 → `blade solution publish --org <org>` → 用 `/open-solution?id=<org>/<name>` 验证闭环。
9. **完整范例**：内联一个最小单角色 Solution 的三件文件全文（参照 `vibe-coding-v2`）。

> 注意 CLAUDE.md 约束：提示词/字段说明里长度限制用「词数」而非「字数」。

### 3.2 blade solution 命令组（需求 2）

新增 `cli/internal/cmd/solution.go`，在 `root.go` 注册。命令：

- `blade solution publish --org <org> [path]`
  - `path` 缺省时取默认 Solution 目录（见 3.4）。
  - 校验 `--org` 非空、`BLADE_SESSION_ID` 存在（与 `skill.go` 同款前置检查与退出码）。
  - 请求 `POST /api/sessions/{id}/solution-publish`，body `{org, path}`，长超时（参照 `skillPublishTimeout`，建议 120s，含打包+上传）。
  - 渲染 `{registry_id, open_url}`，文本 + `--json/--jq`。
- `blade solution validate [path]`
  - **本地校验**：本设计让它走一个轻量后端校验端点 `POST /api/sessions/{id}/solution:validate`（host 侧 `load_manifest`），避免在 Go 侧重复实现 manifest 规则、保证与发布端校验完全一致。
  - 返回 `{ok, errors:[{file, message}]}`。

`docs.go` 的 `blade docs gen-skill` 会自动把新命令矩阵写进容器内 `blade-cli/SKILL.md`，无需手改；策略文案如需补充放 `cli/internal/cmd/skill_header.md`（注意它当前是 skill 专属，若要加 solution 策略可另起一段或新增 header）。

### 3.3 solution-publish 后端端点（需求 3）

**路由**：参照 `server/.../routes/skill_data.py:509` 的 `skill-publish`，新增到 `server/.../routes/solutions.py`：

```
POST /api/sessions/{session_id}/solution-publish   body: {org: str, path: str | None}
POST /api/sessions/{session_id}/solution:validate   body: {path: str | None}
```

- 复用 `_get_owned_session_for_skills` 同款所有权依赖（404/403）。
- 调 `engine.publish_solution(session_id, org, path)` / `engine.validate_solution(session_id, path)`。

**host 侧**：在 `host/.../solutions/remote_sync.py`（或新建 `publish_sync.py` 保持文件行数）补对称函数：

```python
def pack_solution_archive(solution_dir: Path) -> bytes:
    # 1. load_manifest(solution_dir/solution.yaml) + 各 role.yaml  → 失败抛 RemoteSolutionError
    # 2. 收集目录，剔敏感文件(.env/凭证/.git)，防 ../ 越界，zip（顶层即 solution.yaml 所在目录）
def upload_solution_archive(registry_url, org, name, data: bytes, service_token) -> dict:
    # POST {registry}/api/solutions/{org}/{name}/upload  headers X-Service-Token
```

`engine.publish_solution`：解析 path → `pack_solution_archive` → `upload_solution_archive` → 返回 `{registry_id, open_url}`。校验 422 错误用 `RemoteSolutionError` 子类承载 `{file, message}`，路由层映射成 422。

> **外部依赖（需 registry 侧确认）**：registry 的**上传**接口 `POST /api/solutions/{org}/{name}/upload` 目前在本仓不可见（下载接口 `GET .../download` 已被 `remote_sync` 使用）。需与 registry/ClawHub 团队对齐上传接口的路径、鉴权（X-Service-Token vs 用户 PAT）、`name` 的来源（取自 manifest `id` 还是请求参数）、覆盖/版本语义。设计先按此约定落地并标 TODO，联调时校正。

### 3.4 Solution 目录定位约定（需求 2.6）

- `publish/validate` 的 `path` 显式传入时以它为准（相对工作区根）。
- 缺省时约定智能体把待发布 Solution 写在工作区的 `solutions/<id>/`（与 `engine` 的 `user_solutions_root = <workspace>/solutions` 一致，发布后本地即可被 `scan_builtin(extra_roots=...)` 直接加载、便于本地 `/open-solution` 自测）。
- 若缺省目录下有 0 个或多个候选，报输入错误，提示显式传 `path`。

### 3.5 鉴权

- CLI → 后端：沙盒内 `BLADE_API_TOKEN`（用户级 PAT）自动注入，无需处理。
- 后端 → registry：服务间 `X-Service-Token`（`remote_sync._service_token()` 已有），与下载链路一致；组织权限由 registry 侧按 `org` 校验。

## 4. 测试策略

- **host 单测**：`pack_solution_archive` 对合法/非法 manifest 的行为（合法→zip 顶层含 solution.yaml；非法→RemoteSolutionError 带定位）；敏感文件剔除；`../` 越界拒绝。registry 上传用 mock。
- **host 单测**：`validate_solution` 与发布端校验走同一 `load_manifest`，对 `software_factory` / `vibe-coding-v2` / 新 `solution_dev_guide` 所在的 `app-dev` 跑一遍确保不回归。
- **CLI 测试**：`cli/internal/cmd/solution_test.go`，参照 `skill_test.go`，校验前置检查、退出码、`--json/--jq` 裁剪、HTTP 请求体。
- **闭环手测**：在 `app-dev` 会话内 `blade skill use solution_dev_guide` → 写最小 solution → `blade solution validate` → `blade solution publish` → `/open-solution?id=org/name` 拉回运行。
- CI 行数检查：新增 host 文件控制在 1500 行内（倾向新建 `publish_sync.py` 而非堆进 `remote_sync.py`）。

## 5. 安全考虑

- 打包必须剔除敏感文件（`.env`、凭证、`.git`、token）并防 `../` 越界，避免把会话密钥推到 registry。
- `solution-publish` 会把会话工作区内容外发到 registry，属对外发布动作：仅对会话 owner 开放（所有权校验），且只打包指定 Solution 目录、不打包整个工作区。
- registry 侧需按 `org` 做发布权限门禁，禁止越权发布到他人组织。

## 6. 涉及文件清单

新增：
- `host/.../solutions/builtin/app-dev/skills/solution_dev_guide/SKILL.md`
- `host/.../solutions/publish_sync.py`（打包+上传，与 `remote_sync.py` 对称）
- `cli/internal/cmd/solution.go` + `solution_test.go`

修改：
- `host/.../solutions/builtin/app-dev/roles/default/role.yaml`（`local_skills` 追加 `solution_dev_guide`）
- `server/.../routes/registry.py`（新增 `POST /api/registry/solutions/{org}/{name}` 透传，复用现有 `_registry_token`）
- `cli/internal/cmd/solution.go`（CLI 端打 zip + multipart 上传）、`cli/internal/client/client.go`（新增 `PostMultipart`）
- `cli/internal/cmd/root.go`（注册 `solution` 命令组）

外部依赖（非本仓）：
- registry/ClawHub 的 Solution 上传接口契约。

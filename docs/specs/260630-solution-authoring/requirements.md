# 需求文档

## 简介

让智能体能够在沙盒会话内**编写一个新的 Solution**，并把写好的 Solution **通过 `blade` CLI 发布到 skill_registry（ClawHub）**，从而被其他用户通过 `/open-solution` 深链下载、注册、运行。

本需求把现有「skill 编写 + `blade skill publish` 发布」的成熟范式，对称地补齐到 Solution 这一层。现状缺口：

- Solution 目前**只能从 registry 下载注册**（`POST /api/solutions/ensure-from-registry` + `remote_sync.download_and_unpack`），**没有从会话发布上去的通道**。
- `blade` CLI **没有 `solution` 命令组**（只有 skill/memory/session/deploy/resource 等）。
- 没有一份引导智能体「如何写 Solution」的技能文档。

按已确认的方案：

- **编写载体**：在现有 `app-dev` solution 的 `skills/` 下新增一个 `solution_dev_guide` 引导技能（local skill），不新建独立 solution、不改 `software_factory`。
- **发布通道**：新增 `blade solution publish` 命令组 + 后端 `solution-publish` 端点 + registry 上传。

## 需求

### 需求 1 - solution_dev_guide 引导技能

**用户故事：** 作为在 `app-dev` 会话里干活的智能体，我想要一份讲清「Solution 目录契约与编写规范」的技能文档，以便在用户要求做一个新解决方案时，按规范产出可被 registry 接受的 Solution 包。

#### 验收标准

1. 当智能体在 `app-dev` 会话内执行 `blade skill use solution_dev_guide` 时，系统应该返回 `solution_dev_guide` 技能的完整 `SKILL.md`。
2. `solution_dev_guide` 技能应该作为 `local_skill` 内嵌在 `host/.../solutions/builtin/app-dev/skills/solution_dev_guide/`，并被 `app-dev` 的 `default` 角色 `local_skills` 引用。
3. `SKILL.md` 应该覆盖以下契约：`solution.yaml`（manifest_version 3、`id`/`name`/`version`/`layout_type`/`initial_mode`/`roles` 等字段及枚举白名单）、`roles/<id>/{role.yaml, AGENTS.md.j2, init/run.sh}` 的职责、`local_skills` 与 `imported_skills` 的区别与放置位置、`AGENTS.md.j2` 的 Jinja2 约束（`StrictUndefined`、禁用 `include/extends/import`、可用变量 `workspace_dir/current_date/user/session/solution/mode/sandbox.ports`）。
4. `SKILL.md` 应该说明「写完后用 `blade solution validate` 本地校验、`blade solution publish --org <org>` 发布」的标准流程。
5. 当 Solution 的提示词被错误地内联进 `solution.yaml` 的 `system_prompt:` 时，技能文档应该明确指出该写法会被 manifest 校验拒绝，提示词必须放在 `AGENTS.md.j2`。

### 需求 2 - blade solution 命令组

**用户故事：** 作为智能体，我想要一组 `blade solution` 子命令，以便在沙盒内完成 Solution 的本地校验与发布，无需任何额外配置（鉴权由后端注入）。

#### 验收标准

1. 系统应该提供 `blade solution publish --org <organization>` 命令，把当前会话工作区内的 Solution 目录发布到 registry。
2. 当 `--org` 为空时，命令应该以输入错误退出（退出码 2/4 与现有 `blade skill publish` 一致）。
3. 当 `BLADE_SESSION_ID` 缺失时，命令应该以配置错误退出（与现有 skill 命令一致）。
4. 系统应该提供 `blade solution validate [path]` 命令，在不联网的情况下本地校验 Solution 目录的 manifest 合法性，并返回人类可读的错误定位。
5. 默认输出应该是语义化文本；`--json` + `--jq <expr>` 时应该在 CLI 端裁剪字段后输出。
6. 当智能体未指定 Solution 目录时，`publish`/`validate` 应该有明确的默认约定（见设计文档：默认发布工作区约定目录），并在歧义时给出清晰报错。

### 需求 3 - solution-publish 后端端点

**用户故事：** 作为后端，我想要一个会话级发布端点，把会话工作区的 Solution 目录打包并上传到 registry，与现有下载链路对称。

#### 验收标准

1. 系统应该提供 `POST /api/sessions/{session_id}/solution-publish`，请求体含 `org` 与（可选）Solution 目录定位信息。
2. 端点应该做会话所有权校验（404/403），与 `skills:*` 端点一致。
3. 上传前，系统应该用 `manifest.load_manifest` 校验 `solution.yaml` 与各 `role.yaml`；校验失败应该返回 422 并附带错误定位，**不得**把坏包推到 registry。
4. 系统应该把 Solution 目录打成 zip（剥单顶层目录、剔除敏感文件、防 `../` 越界），通过带 `X-Service-Token` 的服务间调用上传到 registry 的上传接口。
5. 上传成功后，端点应该返回 registry 侧的 `org/name`（registry_id）与可用于 `/open-solution` 的链接信息。
6. registry 返回的鉴权/门禁错误（token 无效、组织无权限）应该被映射为对应的 4xx，并把 registry 的原因透传给智能体。

### 需求 4 - 与下载链路对称、闭环可用

**用户故事：** 作为用户，我想要发布出去的 Solution 能立刻被 `/open-solution` 拉回来跑，以便验证整条「编写→发布→分发→运行」闭环。

#### 验收标准

1. 当一个 Solution 通过 `blade solution publish` 发布成功后，使用 `/open-solution?id=<org>/<name>` 应该能由 `ensure_solution_from_registry` 下载、注册并创建会话。
2. 发布端打包的目录结构应该与下载端 `download_and_unpack` 期望的结构一致（顶层即 `solution.yaml` 所在目录）。
3. registry 侧上传接口的契约（路径、鉴权、入参）应该在设计文档中明确标注为外部依赖；若 registry 尚未提供，需求 3 的实现应该以可联调的接口约定先行，并标注 TODO。

## 范围与非目标

- **本期不做**：Studio 构建态新增「Solution 工坊」UI（对标 skill-editor 的 `SkillsPage`）。本期编写态完全由智能体在 `app-dev` 会话内通过 `solution_dev_guide` 技能驱动。
- **本期不做**：新建独立 `solution_editor` solution。
- **本期不做**：Solution 的版本管理 / 灰度 / 回滚等 registry 高级能力。
- **本期不做**：`software_factory` 多角色编排的任何改动。

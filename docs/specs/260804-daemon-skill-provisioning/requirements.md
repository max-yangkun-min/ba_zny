# 需求文档

## 简介

daemon（本机运行时）模式下，智能体的执行环境是用户自己的机器，而不是沙盒容器。当前实现存在一个能力缺口：**内置技能（builtin skills）和运行中安装的技能都没有被放进 daemon 机器的运行环境**。

- 沙盒模式靠「宿主把 builtin 技能文件 bind-mount 进容器 `/root/.agents/skills`」，容器里因此始终有这些文件；提示词也会注入这些技能。
- daemon 模式：
  - `materialize_daemon_session_assets` 只推送**会话级** skill_root，从不推送 builtin；
  - `engine._prompt_builtin_skills_for_session` 对 daemon 会话直接返回 `[]`，提示词根本不提 builtin；
  - `SkillUseService._sync_materialized_skills` 依赖 `set_session_skill_sync` 回调，而该回调**全仓库从未接线**，恒为 `None`，所以运行中 `blade hub skill install/use` 新装的技能也不会推到 daemon。

结果：daemon 会话里智能体既看不到 6 个内置技能，运行中新装的技能也用不了。本需求补齐这两条链路，使 daemon 的技能可用性对齐沙盒。

## 术语

- **builtin 技能**：仓库 `builtin-skills/` 下的全局技能（当前 6 个：`browser-control`、`connect-blade-agent-frontend`、`develop-skill`、`develop-solution`、`mcp2cli`、`资源调度入口`）。跨会话、跨用户共享，随发布版本变化。
- **会话技能 / 安装技能**：会话级 skill_root 中的技能，含建会话时快照的技能与运行中 `blade hub skill install/use` 拉取的技能。
- **provisioning**：服务端通过 daemon RPC 把技能文件写入 daemon 机器。
- **内容指纹（fingerprint）**：对 builtin 技能文件集合内容计算的稳定哈希，用于去重判断是否需要重新推送。

## 需求

### 需求 1 - builtin 技能落到 daemon 全局目录

**用户故事：** 作为使用 daemon 模式的用户，我希望智能体能像在沙盒里一样看到并使用内置技能，以便同一套能力在本机运行时也可用。

#### 验收标准

1. 当 daemon 成功连接（握手完成）时，服务端应把当前 builtin 技能集合写入 daemon 机器的 `<blade_home>/.agents/skills/` 目录。
2. 当 daemon 上该目录已存在且其内容指纹与服务端当前 builtin 指纹一致时，服务端应跳过重新推送。
3. 当服务端 builtin 内容指纹与 daemon 上记录的指纹不一致（例如服务端升级、或本地开发改了技能内容）时，服务端应重新推送并更新指纹标记。
4. 当 provisioning 过程中任一 RPC 失败时，服务端应记录告警并让 daemon 连接继续可用，不得因技能推送失败而断开 daemon 或阻塞其它会话。
5. provisioning 应与 daemon 的 RPC 接收循环并发执行，不得阻塞握手响应或心跳。

### 需求 2 - daemon 会话提示词注入 builtin 技能（daemon 原生路径）

**用户故事：** 作为智能体，我需要在 daemon 会话的 `<available_skills>` 中看到 builtin 技能及其在 daemon 上的真实路径，以便用 Read 直接读取。

#### 验收标准

1. 当会话绑定 daemon 运行时时，`_prompt_builtin_skills_for_session` 应返回 builtin 技能列表（不再返回空）。
2. 当渲染 daemon 会话的 builtin 技能路径时，系统应输出 daemon 原生绝对路径 `<blade_home>/.agents/skills/<name>/SKILL.md`，而不是沙盒容器路径 `/root/.agents/skills/<name>/SKILL.md`。
3. 当 daemon 连接不可用（离线）导致拿不到 `blade_home` 时，系统应安全降级为返回空列表，不得输出错误路径或抛异常中断提示词构建。
4. daemon 会话的 builtin 路径必须与需求 1 provisioning 的落地路径完全一致（同一 `<blade_home>/.agents/skills` 前缀）。

### 需求 3 - 运行中安装的技能同步到 daemon

**用户故事：** 作为使用 daemon 模式的用户，当智能体运行中通过 `blade hub skill install/use` 安装新技能后，我希望这些技能文件立即出现在 daemon 上，以便智能体本次就能读取和执行它。

#### 验收标准

1. 当 `SkillUseService` 完成一次 install/use 且当前会话绑定 daemon 时，系统应把该会话的 skill_root 增量同步到 daemon 的 `<home>/.blade/runtime/<session_id>/skills`。
2. 当当前会话绑定沙盒运行时时，`set_session_skill_sync` 回调应为无副作用的空操作（沙盒沿用既有容器同步链路）。
3. 当同步过程中 RPC 失败时，系统应以明确错误告知调用方（沿用现有 `SkillExecutionError("同步 Skill 到 daemon 失败：…")` 语义），不得静默吞掉。
4. 同步后 daemon 上会话技能目录的路径，必须与 `_session_skill_display_root` 给提示词的路径一致。

### 需求 4 - 一致性与非回归

**用户故事：** 作为维护者，我希望本改动不破坏沙盒模式，也不引入向前兼容负担。

#### 验收标准

1. 当会话为沙盒模式时，builtin 提示词注入、路径渲染与技能可用性应与改动前完全一致。
2. 系统不得为本能力新增环境变量开关；provisioning 与同步能力应随镜像升级默认生效。
3. 不得引入新的 SDK/Server 版本兼容校验；builtin 去重使用内容指纹，不复用版本兼容协议。
4. daemon 侧不新增 RPC 方法即可完成 provisioning（复用既有 `create_directory`/`write_file`/`path_info`/`read_file`）。

## 非目标

- 不解决 builtin 技能**运行时依赖**在任意 daemon 机器上的可用性（例如 `mcp2cli` 二进制、`browser-control` 的浏览器依赖是否已安装）。本需求只保证技能**文件存在且被提示词正确引用**；运行时依赖缺失时按工具自身报错处理，另行评估。
- 不改变沙盒模式的 builtin 挂载方式。
- 不做历史 daemon 会话的追溯性修复（已存在会话下次进入即走新链路即可）。

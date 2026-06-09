# 需求文档

## 简介

统一沙盒内的 agent home 目录布局，对齐开源社区事实标准（codex / pi-mono / vercel-labs skills CLI 共同收敛的约定）。

当前布局有三个问题：

1. **沙盒环境描述 AGENTS.md 丢失**：镜像把 `AGENTS.md` 烘焙在 `/root/.blade/AGENTS.md`，但持久化 user-home 卷会把整个 `/root` 挂载遮蔽掉，导致 host 读不到这份描述，智能体不知道沙盒预装了哪些 CLI/包，会重复探测和安装。
2. **目录命名与社区不一致**：内置 skill 落在 `<session>/.agent/skills/`（单数 `.agent`），社区标准是 `.agents/skills/`（复数）。
3. **多一层 `builtin/` 中间目录**：内置 skill 实际落在 `<session>/.agent/skills/builtin/<name>`，比标准的 `.agents/skills/<name>` 多一层。

社区事实标准（见 design.md 调研）：
- agent home 是一个统一目录，`AGENTS.md` 与 `skills/<name>/` 平级共存
- skill 目录的中立权威位置是 **`.agents/skills/<name>/`**（vercel-labs/skills CLI，适配 70+ agent），各 agent 专属目录都软链到它
- 两级作用域：**全局** `~/.agents/skills`（所有会话共享）+ **项目/会话级** `<workspace>/.agents/skills`（运行时安装的归本会话）
- 上下文文件统一命名 `AGENTS.md`；skill 单元为目录 + `SKILL.md`（frontmatter: name + description）

本项目尚未发布，**不考虑向后兼容**：旧会话的 `.agent/skills/builtin` 直接弃用，不做数据迁移。

## 关键决策

| 编号 | 决策 | 选择 |
|---|---|---|
| **D-01** | 目录命名 | `.agent`（单数）统一改为 `.agents`（复数），对齐社区标准 |
| **D-02** | 去掉 `builtin/` 中间层 | 内置 skill 从 `core/builtin_skills/builtin/<name>` 平铺到目标 `.agents/skills/<name>`，不再保留 `builtin` 这一层 |
| **D-03** | mcp2cli 纳入方式 | **vendor 拷贝**：把 `knowsuchagency/mcp2cli` 的 `SKILL.md` 拷进 `core/builtin_skills/builtin/mcp2cli/`，提交进 git。理由：沙盒/算力盒子断网，build 不能联网拉取；与现有全部 builtin skill 一致；该 skill 仅一个自包含 SKILL.md，零附带资源。不引入 git submodule，不依赖 skills-lock 联网机制 |
| **D-04** | 两级作用域 | **全局**：`$HOME/.agents/skills/`（每容器一份，放内置 skill）+ `$HOME/.agents/AGENTS.md`；**会话级**：`$HOME/智能助手工作空间/<sess>/.agents/skills/`（智能体运行时自己装的 skill）。运行时 skill 发现需同时扫两层 |
| **D-05** | AGENTS.md 投递方式 | host 在建容器后把 `AGENTS.md` 与内置 skill 一起铺设到容器 `/root/.agents/` 下（`/root` 被持久卷遮蔽，不能靠镜像烘焙）。内置 skill 源取自 blade-agent 自身的 `core/builtin_skills/builtin`，始终匹配当前后端版本 |
| **D-06** | 不做数据迁移 | 旧 `.agent` 目录不迁移、不兼容读取；新会话只用 `.agents` |

## 需求

### 需求 1 - 沙盒环境描述可靠注入

**用户故事：** 作为使用沙盒的智能体，我想要在每次会话开始时都能拿到沙盒环境描述（预装的 CLI 与包清单），以便不重复做存在性探测和安装。

#### 验收标准

1. 当沙盒容器创建完成后，host 应该把沙盒环境描述写入容器内 `/root/.agents/AGENTS.md`，且该路径不被 user-home 卷遮蔽。
2. 当智能体会话开始构建 system prompt 时，PromptBuilder 应该能读到这份描述并注入（保持现有 `<agents-md source="sandbox">` 包裹）。
3. 当容器为持久化模式、跨多个会话复用时，每次（重）建容器都应刷新这份描述，使其与当前沙盒镜像/后端版本一致。

### 需求 2 - 内置 skill 落在标准全局目录

**用户故事：** 作为智能体，我想要内置 skill（blade-cli 等）出现在符合社区标准的全局目录，以便发现和读取逻辑统一、可预测。

#### 验收标准

1. 当沙盒容器创建完成后，host 应该把 `core/builtin_skills/builtin/` 下的每个 skill 平铺复制到容器内 `/root/.agents/skills/<name>/`（去掉 `builtin` 中间层）。
2. 当智能体在沙盒里查找内置 skill 时，应该能在 `$HOME/.agents/skills/<name>/SKILL.md` 找到，无需经过 `builtin/` 子目录。
3. 当 `_common` 等非 skill 目录存在时，复制逻辑应该保持现有排除规则。

### 需求 3 - 会话级 skill 目录改用复数命名

**用户故事：** 作为智能体，我想要运行时自己安装的 skill 留在本会话目录，且命名与全局一致，以便两级作用域风格统一。

#### 验收标准

1. 当 host 为会话准备 skill 目录（registry 同步、solution skill、主 skill 快照、resync 等）时，路径应该统一为 `<workspace>/.agents/skills/`（原 `.agent` → `.agents`）。
2. 当容器内工具解析 skill 路径（`container_skill_location` 等）时，应该映射到 `.agents/skills/`。
3. 当运行时 skill 发现执行时，应该同时覆盖全局 `$HOME/.agents/skills` 与会话级 `<workspace>/.agents/skills` 两层。
4. 当 `.sources.json` 写入/读取、resync 区分同步 skill 与用户自定义 skill 时，逻辑应该照常工作，仅目录名变化。

### 需求 4 - mcp2cli 作为默认内置 skill

**用户故事：** 作为业务用户的智能体，我想要默认就能用 mcp2cli 把 MCP server / OpenAPI / GraphQL 当命令行调用，以便无需额外安装就能接外部能力。

#### 验收标准

1. 仓库 `core/builtin_skills/builtin/mcp2cli/SKILL.md` 应该存在（vendor 自 knowsuchagency/mcp2cli），并随其他内置 skill 一起被铺设到沙盒。
2. 当智能体搜索 / 列举 skill 时，mcp2cli 应该作为可用 skill 出现。
3. mcp2cli 的 pip 包已在沙盒镜像预装（`requirements-ai.txt`），SKILL.md 不应要求联网安装运行时。

### 需求 5 - 路径常量集中、无残留旧路径

**用户故事：** 作为维护者，我想要 agent home 与 skill 目录的路径来自集中定义，以便未来调整只改一处、且没有散落的 `.blade` / `.agent` 旧路径。

#### 验收标准

1. 当代码引用 agent home（`/root/.agents`）、AGENTS.md 路径、skill 根目录名（`.agents`）时，应该来自集中的常量/辅助函数，而非散落硬编码。
2. 当重构完成后，host/server/cli 中不应再有指向旧 `.blade/AGENTS.md` 或 `.agent/skills` 的功能路径（测试夹具按需更新）。
3. 当 server 的会话文件访问控制原本拒绝 `.blade` 时，应该相应调整为保护新的 `.agents`（如该保护仍需要）。

---
name: 解决方案开发指南
description: >-
  当需要编写一个新的「解决方案（Solution）」——一套决定会话初始提示词、角色分工、
  内嵌技能与界面布局的可复用方案包，并发布到解决方案库供他人打开使用时使用
---

# 解决方案开发指南

一个**解决方案（Solution）就是一个目录包**，以顶层 `solution.yaml` 为清单，约定布局组织角色、内嵌技能、界面与（可选）部署文件。写好后用 `blade solution publish` 发布到解决方案库，其他人即可通过打开链接下载、运行。

> 区分两件事：用「应用开发」做的是**一个具体应用**；写解决方案做的是**一类可复用的工作方案本身**——它规定了新会话一打开就具备的角色、提示词、技能和界面。

> **本技能含两个类型专项子文档**（同目录），到 §7 选完类型后**务必先读对应那个再动手**：
> - **[`embedded.md`](embedded.md)** —— 内嵌方案的界面 `ui.json` 怎么写
> - **[`custom.md`](custom.md)** —— 自定义方案怎么用 SDK / 用哪个模板 / 打包发布
>
> 会话里读取：`cat .agents/skills/solution_dev_guide/embedded.md`（或 `custom.md`）。

## 1. 什么时候写解决方案

用户想要「做一个新的工作助手 / 一套固定的业务流程 / 一类能反复使用的场景方案」，且希望它能被分发给其他人打开使用时。典型：智能标书助手、客服分派助手、合同审查流程。

## 2. 目录结构

```
<solution>/
├── README.md            # 给人看的总说明（推荐）
├── solution.yaml        # 顶层清单（必需）
├── ui.json              # 可选：界面定义（layout_type=solution-app 时读）
├── logo.svg             # 可选：图标（或 logo/ 目录放多尺寸）
├── roles/               # 角色
│   └── <role-id>/
│       ├── role.yaml        # 角色元数据（必需）
│       ├── AGENTS.md.j2     # 可选：该角色的提示词模板
│       └── init/run.sh      # 可选：会话创建时执行一次
├── skills/              # 内嵌技能（被 role 的 local_skills 引用）
│   └── <skill-id>/SKILL.md      # 也支持 skills/builtin/<skill-id>/SKILL.md
├── deploy/              # 可选：仅 type=custom 自带服务时需要
│   ├── meta.yaml
│   └── docker-compose.yaml
└── source_codes/        # 可选：自带前端/服务的源码
```

约定文件名固定：`solution.yaml` / `role.yaml` / `SKILL.md` / `README.md`。

## 3. `solution.yaml` —— 顶层清单

| 字段 | 类型 | 必需 | 说明 |
|------|------|:--:|------|
| `id` | str | ✔ | 解决方案 id，发布默认用它作方案名。只能 `字母数字` 开头，含 `字母数字 . - _` |
| `name` | str | ✔ | 显示名称 |
| `manifest_version` | int | ✔ | 固定写 `3` |
| `version` | str | ✔ | 版本号（**必填**，如 `0.1.0`；仅作展示、不做版本控制，但缺了打开/运行会校验失败） |
| `description` | str | | 一句话描述 |
| `layout_type` | str | ✔ | 布局，枚举见下（**必填**，纯对话填 `default`）；漏写会「发得出去、打不开」 |
| `type` | str | | `embedded`（内嵌，复用平台页面）或 `custom`（自定义，自带前端+`deploy/`）。缺省按是否需安装推断 |
| `initial_mode` | str | | `planning` 或 `executing` |
| `initial_message` | str | | 会话首条消息 |
| `skill_tools_enabled` | bool | | 是否启用技能工具 |
| `roles` | list[str] | ✔ | 角色 id 列表，对应 `roles/` 子目录名 |
| `data` | dict | | 业务自定义数据（多角色编排蓝图等） |

`layout_type` 枚举：`default`（标准对话）、`chat-only`（纯对话）、`chat-preview`（对话+预览）、`skill-editor`、`blade-coa`、`solution-app`（应用式：项目列表+创建表单+对话，配 `ui.json`）。

> **embedded 要带界面时，默认用 `solution-app`（展示体验最好）**：应用式三段界面 + 可配卡片统计/上传表单，正式方案首选。`chat-preview` 是更轻的「对话 + 右侧单文件预览」，只在方案很轻、就出一份可预览文档时用；纯对话用 `default` / `chat-only`。区别与选型详见 [`embedded.md`](embedded.md) §0。

最小示例：

```yaml
id: contract-review
name: 合同审查助手
manifest_version: 3
version: "0.1.0"
description: 上传合同，逐条标出风险点并给出修改建议
layout_type: default
initial_mode: executing
skill_tools_enabled: true
roles:
  - default
```

## 4. `roles/<role-id>/role.yaml` —— 角色

| 字段 | 类型 | 必需 | 说明 |
|------|------|:--:|------|
| `id` | str | ✔ | 角色 id（= 目录名） |
| `name` | str | ✔ | 显示名 |
| `version` | str | ✔ | 版本号（**必填**，如 `0.1.0`；漏写会导致方案能发布却无法打开运行） |
| `description` | str | | 角色职责 |
| `layout_type` | str | | 角色级布局（缺省回退到 solution 级） |
| `initial_mode` | str | | `planning` / `executing` |
| `initial_message` | str | | 首条消息 |
| `local_skills` | list[str] | | 内嵌技能 id，指向 `skills/<id>/` 或 `skills/builtin/<id>/` |
| `imported_skills` | list[str] | | 引用解决方案库里已注册的技能 id |

> `id` / `name` / `version` 三个是**硬性必填**：解决方案库校验较松不查它们，但打开/运行方案时会严格校验，漏写会「发得出去、打不开」。

附带文件：`AGENTS.md.j2`（角色提示词）、`init/run.sh`（会话创建时跑一次，做初始化）。

```yaml
id: default
name: 合同审查助手
version: "0.1.0"
description: 审查合同条款、标注风险、给修改建议
layout_type: default
initial_mode: executing
local_skills:
  - contract_review_guide
imported_skills: []
```

## 5. 提示词：`AGENTS.md.j2`

角色提示词**必须**写在 `roles/<id>/AGENTS.md.j2`（或 solution 根的 `AGENTS.md.j2` 作各角色兜底）。**禁止**把提示词内联进 `solution.yaml` 的 `system_prompt:` 字段——会被校验拒绝。

它是 Jinja2 模板，约束：

- 用 `StrictUndefined`——引用了不存在的变量会直接报错，别拼写错。
- **禁用** `{% include %}` / `{% extends %}` / `{% from %}` / `{% import %}`。
- 可用变量：`workspace_dir`、`current_date`、`user`、`session`、`solution`、`mode`、`sandbox.ports`。

写法上让智能体「不预置知识、先读技能」：做任何事前先 `blade skill use <技能名>` 读对应内嵌技能，再动手。

## 6. 内嵌技能 vs 导入技能

- **`local_skills`**：技能跟解决方案一起走，放 `skills/<id>/SKILL.md`。每个 `SKILL.md` 必须有 frontmatter，且 `name` / `description` 非空。方案自带、强绑定的能力用它。
- **`imported_skills`**：引用解决方案库里别人已发布的通用技能，不复制进包。多个方案共用的通用能力用它。

> **技能目录布局**：`skills/<id>/SKILL.md`（扁平）和 `skills/builtin/<id>/SKILL.md` 两种都可以，运行、校验、解决方案库计数都一致——**默认用更简单的扁平 `skills/<id>/` 即可**，不必套一层 `builtin/`。

技能本身怎么写见 `blade skill use skill_dev_guide`。

## 7. 选类型：`embedded` 还是 `custom`

> **默认优先用 `embedded`。** 除非平台现成页面确实满足不了（需要独特交互/可视化，或一个自带前后端的独立服务），否则一律用 embedded——它不用自己写前端、不用部署、发布即可打开运行，最省事也最稳。custom 要写代码、要真部署、维护成本高，是最后手段，不确定时就选 embedded。

`solution.yaml` 的 `type` 决定方案形态，两条路，选一个，再读对应**专项指南**：

| type | 什么样 | 界面/代码 | 专项子文档（**必读**） |
|------|--------|-----------|----------|
| **embedded**（内嵌，默认） | 复用平台页面，不自带前端 | 纯对话/轻量用 `layout_type: default`/`chat-only` 直接就行；要「项目列表 + 创建表单」的应用式界面用 `layout_type: solution-app` + `ui.json` | **[`embedded.md`](embedded.md)**（`ui.json` 怎么写） |
| **custom**（自定义） | 自带前端/服务，自己写代码，用到 blade-agent 能力 | 用 **vibe-coding-v2** 模板 + `@blade-hq/agent-kit` SDK 自建 app，打包 `source_codes/` + `deploy/` | **[`custom.md`](custom.md)**（SDK 怎么用、用哪个模板、怎么打包发布） |

> 选好类型后，先读对应子文档再动手（同本技能目录下）：
> - embedded 界面（ui.json）→ 读 [`embedded.md`](embedded.md)：`cat .agents/skills/solution_dev_guide/embedded.md`
> - custom 自定义前端 → 读 [`custom.md`](custom.md)：`cat .agents/skills/solution_dev_guide/custom.md`

- **绝大多数方案是 embedded**：一个角色 + 提示词 + 内嵌技能就够了，`type: embedded` + `layout_type: default`，连 `ui.json` 都不用——最省事。
- 只有当平台现成页面满足不了、需要自定义界面/可视化/独立服务时，才走 custom。
- `README.md`（推荐写）与 `logo`：见 §2；`logo` 也可在 `solution.yaml` 写 `logo: logo.svg` 显式指定。

## 9. 标准流程：查组织 → 写 → 发布 → 验证

1. 在工作区建目录（建议 `solutions/<id>/`），按上面结构写文件。
2. **先查你能发布到哪个组织**——**不要凭空猜** `local` / `default` / `my-org` 之类：解决方案库里通常没有这些组织，发布会直接 404 失败。用注入的 `BLADE_API_URL` / `BLADE_API_TOKEN`（沙盒内自动有）查可写组织：
   ```bash
   curl -s "$BLADE_API_URL/api/registry/skills/orgs" -H "Authorization: Bearer $BLADE_API_TOKEN"
   ```
   返回里挑 **`can_author: true`** 的那个组织发布——通常是 `kind: personal`、`is_mine: true` 的「你自己的组织」。例如：
   ```json
   {"org_options":[
     {"id":"blade","kind":"org","is_mine":false,"can_author":false},
     {"id":"osadmin","kind":"personal","is_mine":true,"can_author":true}
   ]}
   ```
   → 该发到 `osadmin`（`can_author:true`），而不是 `blade`（只读）或 `local`（不存在）。
3. **发布**到上一步选出的组织（首次发布）：
   ```bash
   blade solution publish --org <上一步 can_author 为 true 的组织> solutions/<id>
   ```
   解决方案库会统一校验，**不合规会一次性列出全部要修正的问题**；逐条改完重发即可。
   再次发布同名方案要加 `--overwrite`。方案名默认取 `solution.yaml` 的 `id`，可用 `--name` 覆盖。
4. **验证闭环**：发布成功会返回打开链接 `/open-solution?id=<组织>/<名称>`，打开它就能下载、注册并运行你的方案。

## 10. 完整范例（最小单角色 embedded 方案）

`solutions/contract-review/solution.yaml`：

```yaml
id: contract-review
name: 合同审查助手
manifest_version: 3
version: "0.1.0"
description: 上传合同，逐条标出风险点并给出修改建议
layout_type: default
initial_mode: executing
skill_tools_enabled: true
roles:
  - default
```

`solutions/contract-review/roles/default/role.yaml`：

```yaml
id: default
name: 合同审查助手
version: "0.1.0"
description: 审查合同条款、标注风险、给修改建议
layout_type: default
initial_mode: executing
local_skills:
  - contract_review_guide
imported_skills: []
```

`solutions/contract-review/roles/default/AGENTS.md.j2`：

```jinja
你是「合同审查助手」。今天是 {{ current_date }}，工作目录 {{ workspace_dir }}。

接到合同审查请求时，先 `blade skill use contract_review_guide` 读审查规范，再逐条审查。
不要凭空作答，所有结论以技能里的规范为准。
```

`solutions/contract-review/skills/contract_review_guide/SKILL.md`：

```markdown
---
name: 合同审查规范
description: 审查合同时，逐条对照风险清单标注问题并给出修改建议
---

# 合同审查规范

## 风险清单
1. ……
```

写完后按 §9 的流程：先 `curl "$BLADE_API_URL/api/registry/skills/orgs" -H "Authorization: Bearer $BLADE_API_TOKEN"` 查出 `can_author:true` 的组织，再 `blade solution publish --org <该组织> solutions/contract-review`，按解决方案库返回的问题清单（若有）修正后重发。

# 需求文档 - AGENTS.md 注入与运行时环境感知

> 本 spec 已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代：当前 AGENTS.md 类正文、Skill catalog 和 runtime context 均作为 sourced User Context，不再进入 system prompt。本文仅保留为历史决策记录。

## 简介

让智能体在每次会话启动时自动感知当前运行环境，无需用户手动告知，也无需智能体先用工具去探测。
信息分两类：

1. **静态信息**：写在文件里的环境说明（在沙盒里运行/已预装哪些包等），通过 `AGENTS.md` 提供
2. **动态信息**：每次会话可能不同的运行时状态（当前是联网还是离线），由 host 在构造 system prompt 时计算并注入

本功能既服务于沙盒（沙盒镜像构建时预置一份 AGENTS.md），也是通用机制（用户在本地任何项目下都能放
`workspace/.blade/AGENTS.md` 或 `~/.blade/AGENTS.md` 来追加项目/全局上下文给智能体）。

## 关键决策

- **D-01**：注入机制为「文件 → system prompt」，host 在构造 prompt 时读文件并拼接。智能体**不需要**主动用 Read 工具去读 AGENTS.md
- **D-02**：支持两个文件路径，按顺序拼接（都存在则两段都注入，全局在前、项目在后，让项目级内容更靠近末尾、更"新鲜"）：
  - `~/.blade/AGENTS.md`（用户全局；沙盒里预置在此路径）
  - `<workspace>/.blade/AGENTS.md`（项目级；workspace 取 PromptBuilder 收到的 `user_workspace`）
- **D-03**：网络状态信息**不写进 AGENTS.md**（这是动态的），而是 PromptBuilder 单独生成 `<runtime-context>` 段，告诉智能体当前联网/离线。判定依据：**新增一个独立的环境变量 `BLADE_NETWORK_ONLINE`**，默认值视为 `false`（离线）；只有显式设置为 `true` / `1` / `yes`（大小写不敏感）时才视为联网。**不**从 `BRAVE_SEARCH_API_KEY` 或其他工具相关变量推断——网络状态是部署决定，必须由部署者显式声明
- **D-04**：沙盒镜像里的 `/root/.blade/AGENTS.md` 由 Dockerfile 在镜像构建时生成，内容来自仓库里维护的模板文件 `docker/sandbox-images/default/AGENTS.md.tmpl`。这个模板手写维护（不自动从 requirements.txt 抓包列表），原因是：包列表不会频繁变，手写能保证以智能体视角组织内容
- **D-05**：完整包清单文件（apt-packages.txt 和 5 个 requirements-*.txt）也 COPY 到沙盒镜像的 `/opt/blade/sandbox-meta/` 下，AGENTS.md 末尾指向这些路径。智能体需要确认某个包是否存在时可读这些文件
- **D-06**：本地非沙盒环境下，`~/.blade/AGENTS.md` 默认不存在（不需要任何安装步骤创建），用户想用就自己写
- **D-07**：AGENTS.md 文件大小**不限制、不截断**。用户自己写得多大就多大，由用户对 prompt 长度负责
- **D-08**：读取失败（文件存在但 IO 错误、编码错误）走"静默跳过 + 日志 warning"路径，不影响会话启动

## 需求

### 需求 1 - 通用 AGENTS.md 自动注入

**用户故事：** 作为 blade 用户，我想把项目相关的固定背景信息写在 `<workspace>/.blade/AGENTS.md`
里，这样每次新开会话智能体都能自动知道这些信息，我不用每次都重复告知。

#### 验收标准

1. 当 `<workspace>/.blade/AGENTS.md` 存在时，其内容会被注入到 system prompt 中
2. 当 `~/.blade/AGENTS.md` 存在时，其内容会被注入到 system prompt 中
3. 当两个文件都存在时，两段内容都会被注入，全局段在前、项目段在后
4. 当两个文件都不存在时，system prompt 不出现 AGENTS.md 相关内容（不输出空标签）
5. 当文件存在但读取失败（编码错误/权限错误等）时，记录 warning 日志，但会话正常启动，不中断
6. 注入内容用 `<agents-md source="...">` 标签包裹，便于智能体识别来源

### 需求 2 - 沙盒预置 AGENTS.md

**用户故事：** 作为 blade 智能体，当我运行在沙盒里时，我应该立刻知道这是个沙盒环境、有哪些预装能力，
不用为了搞清这点专门去跑探测命令。

#### 验收标准

1. 沙盒镜像构建后，容器内 `/root/.blade/AGENTS.md` 存在，且内容来自仓库里维护的模板
2. 沙盒镜像构建后，容器内 `/opt/blade/sandbox-meta/` 目录存在，包含 `apt-packages.txt`
   和 `requirements-{sci,office,media,web,ai}.txt` 共 6 个文件，内容与 Dockerfile 使用的清单一致
3. AGENTS.md 模板内容以智能体视角组织（"你具备这些能力 / 已预装这些包"），首段告知"你在 Blade 沙盒里运行，
   用户文件和工作目录在 /workspace"
4. 包清单按类目分组（运行时与系统工具 / 数据科学 / 办公文档 / 媒体 / Web / AI），每类下直接列代表性包名
5. AGENTS.md 末尾指向 `/opt/blade/sandbox-meta/` 下的完整清单文件路径，并说明"如需精确版本/未列出的包查这里"

### 需求 3 - 运行时网络状态注入

**用户故事：** 作为 blade 智能体，我需要明确知道当前会话是联网还是离线，这样我才不会在离线环境下
尝试调用外部 API 或建议用户搜索网络。

#### 验收标准

1. 当 host 启动会话时，从 `BLADE_NETWORK_ONLINE` 环境变量判定网络状态；默认（未设置或设置为
   `false` / `0` / `no` / 空串）一律视为离线
2. 仅当 `BLADE_NETWORK_ONLINE` 显式设置为 `true` / `1` / `yes`（大小写不敏感）时视为联网
3. 当判定为联网时，system prompt 包含一段 `<runtime-context>`，明确告知"当前网络状态：联网，
   可使用 web_search / web_fetch 等工具"
4. 当判定为离线时，system prompt 包含一段 `<runtime-context>`，明确告知"当前网络状态：离线，
   无法访问互联网，不要尝试调用外部 API"
5. 该段始终输出，让智能体每次都能确认状态
6. 该段在 system prompt 中的位置应在 AGENTS.md 之后、date reminder 之前
7. `.env.example` 中新增 `BLADE_NETWORK_ONLINE` 配置项注释说明，列出在"运行环境"分类下

## 非目标

- **不**实现"运行时根据网络探测结果动态更新"，判定只在会话启动时做一次
- **不**实现 AGENTS.md 的模板渲染（Jinja 变量替换等），文件是纯文本
- **不**做"按当前用户身份/角色加载不同 AGENTS.md"，路径固定
- **不**对 AGENTS.md 做大小限制或内容审查
- **不**自动从 requirements.txt 抓包列表生成 AGENTS.md（D-04），手写维护

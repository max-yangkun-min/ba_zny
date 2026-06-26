---
blade_builtin: true
name: blade-cli
description: >
  Blade CLI 用法手册：在沙盒里通过 `blade` 命令操作技能（skill）、记忆（memory）、历史会话（session）和后台任务（bg）。
  当任务可能需要某个技能、用户 @ 提及技能、或要执行技能内的工具时，
  使用 `blade skill search / use / run`。
  当用户要求记住偏好/事实/角色心得、想召回旧记忆、问"我有哪些记忆/笔记/经验"、说"记住这个"、
  "忘记那个"、"查一下之前怎么处理的"、"看看 memory"、或任何与 memory / 记忆 / 召回 /
  偏好持久化相关的请求时，先读本 skill 了解命令，然后直接在 bash 里调用 `blade memory ...`。
  当用户提及"上次"、"之前做的"、"昨天的文件"、"之前那个会话"、"历史任务"等跨会话信息需求时，
  使用 `blade session ...` 查找历史会话和文件。
  当需要查看、读取后台任务运行状态或日志时，使用 `blade bg ...`，不要直接读取 `.agent/bg_tasks` 内部文件。
  也覆盖 skill_comment（对某 skill 的使用心得）与 biz_role（业务角色记忆）的写入。
  当用户在应用开发场景要把做好的应用上线/发布/部署/分享时，用 `blade deploy`（从当前目录向上查找 blade-app.yaml）。
---

# Blade CLI

Blade Agent 的命令行工具，沙盒内可直接使用。环境变量 `BLADE_API_URL`、
`BLADE_API_TOKEN` 与 `BLADE_SESSION_ID` 由后端在会话启动时自动注入，**无需手动登录**。

## 何时该用

### blade skill
- 任务可能需要某个技能（不确定有哪些 → `search`；已知技能名 → 直接 `use`）
- 用户在消息中 @ 提及了技能（`/技能名`）→ 直接 `blade skill use <技能名>`
- 技能内容声明了工具，需要执行 → `blade skill run`

### blade memory
- 写入新记忆（用户偏好、事实、角色心得、skill 使用经验）
- 搜索/枚举/读取已有记忆
- **不要**用本 CLI 删除或修改旧记忆（v1 不支持，请在 Web 控制台操作）

### blade session
- 用户提到"上次"、"之前做的"、"昨天"、"历史任务"等跨会话信息
- 需要复用其他会话里已生成的文件（把历史文件拷到当前工作目录）
- 不知道文件在哪个会话里，需要按文件名或关键词搜索

### blade bg
- 查看当前会话后台任务列表、状态和日志
- BgBash 启动后，先用 `blade bg list --json` 获取任务 ID（如 `BG01`）
- 用 `blade bg status BG01 --json` 获取状态、PID/PGID、退出码和最近输出
- 用 `blade bg logs BG01 --tail 80 --json` 获取受控长度的日志
- 用 `blade bg stop BG01 --json` 停止不再需要的后台任务
- **不要**默认执行 `cat .agent/bg_tasks/...`、`cat combined.log`、`cat status.json`、`cat exitcode`

### blade deploy
- 应用开发完成、用户要把应用正式上线 / 长期访问 / 分享
- 仅在「应用开发」类场景使用；发布前在应用目录写好 `blade-app.yaml`，然后 cd 到该目录执行 `blade deploy`

---

## 命令一览

```
blade skill search <query>   [--limit N]
blade skill use <id-or-query>
blade skill run <skill-id> <tool-name> [--args '<json>']
blade skill orgs
blade skill publish --org <org-id>

blade memory search <query>  [--scope ...] [--owner ...] [--topic ...] [--limit N]
blade memory list            [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--limit N] [--offset N]
blade memory get <id>
blade memory write --content "..." [--type feedback|experience] [--scope ...] [--owner ...] [--topic ...] [--skill ...] [--reason "..."]

blade session list           [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--limit N] [--offset N]
blade session search <query> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--limit N]
blade session files <id>     [--dir <子目录路径>]
blade session find-file <pattern>  [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--session-limit N]
blade session copy-file <id> <file-path>  [--out <本地路径>]

blade bg list               # 列出当前会话后台任务
blade bg status [task-id]   # 查看任务状态；只有一个任务时可省略任务 ID
blade bg logs [task-id]     [--tail N]  # 读取最近 N 行日志；只有一个任务时可省略任务 ID
blade bg stop [task-id]     # 停止任务；只有一个任务时可省略任务 ID

blade deploy                 # 发布/更新（从当前目录向上找 blade-app.yaml，自动识别会话）
blade deploy status          # 查看当前会话应用的发布状态
blade deploy logs [--tail N] # 查看运行日志（默认 100 行）
blade undeploy               # 下线当前会话应用

blade browser ...           # 控制用户浏览器中绑定到当前会话的页面（详见 browser-control skill）

blade version
```

全局选项：

- `--json` 输出 JSON
- `--jq <expr>` 在 CLI 进程内对 JSON 结果应用 jq 表达式，**裁剪在进入对话上下文之前发生**
- `--api-url` / `--api-token` 覆盖环境变量（一般不需要）

---

## blade skill

技能的发现、读取、工具执行全部通过 CLI 完成。

### 典型工作流

```bash
# 1. 不确定该用什么技能时，先搜索（支持多个关键词、空格分隔的模糊搜索，
#    关键词写宽松些、多写几个相关词更容易命中，搜不到再放宽重试）
blade skill search "数据分析 报表 图表"

# 2. 读取技能：一步返回技能全文 + 工具清单（含参数签名）
#    也可以直接传关键词，找不到精确 id 时会自动搜索
blade skill use data-analysis

# 3. 技能包含工具时，按 use 输出的签名执行
blade skill run data-analysis analyze --args '{"file": "data.csv", "top_n": 5}'

# 4. 在 Skill 开发会话中，先查看可发布组织，再将 skill_data/ 发布到 Skill Hub
blade skill orgs
blade skill publish --org blade
```

### 注意事项

- 用户 @ 提及技能（消息里出现 `/技能名`）时，跳过 search 直接 `blade skill use <技能名>`
- **`blade skill run` 首次执行包含依赖安装，可能耗时数分钟**：执行 Bash 时把 timeout 设大（建议 ≥ 600 秒），不要用默认值
- `blade skill orgs` 返回可发布组织；`blade skill publish --org <org-id>` 里的 `<org-id>` 填返回列表中的 `id`，不是展示名
- `blade skill publish` 只用于 Skill 开发会话，发布当前会话工作区的 `skill_data/`
- `use` 输出的工具参数签名来自静态解析，是 best-effort；若执行时报参数校验错误，按错误信息中返回的完整 schema 修正后重试
- `run` 的大结果会落盘到工作区并返回文件路径，按需读取文件，不要假设结果全部内联
- 技能正文里的 `[[子技能名]]` 引用表示该子技能也需要读取（`blade skill use <子技能名>`）
- 对技能的使用心得用 `blade memory write --scope skill_comment --skill <技能名>` 记录；与某技能相关的记忆务必带上 `--skill`，系统不会自动推断归属

---

## blade memory

### scope 怎么选

| scope          | 适用场景                                       | owner 默认                                |
|----------------|------------------------------------------------|-------------------------------------------|
| `user`         | 关于用户本身的偏好/事实                        | 当前用户 ID（不要手动传 --owner）         |
| `biz_role`     | 关于某业务角色的，比如"法务专员的工作流程"     | 必须显式传 `--owner solution:xxx/biz_role:yyy` |
| `skill_comment`| 对某 skill 的使用心得，配合 `--skill <name>`   | 自动 = skill 名                           |

### 写入示例（最高频）

```bash
# 用户偏好
blade memory write --scope user --type feedback \
  --content "用户偏好 Python 3.12 + UV 管理依赖" \
  --topic coding-style

# 业务角色心得
blade memory write --scope biz_role --type experience \
  --owner "solution:contract_review/biz_role:legal_specialist" \
  --content "法务在审合同时会优先核对违约金条款" \
  --topic workflow

# 对 skill 的使用心得
blade memory write --scope skill_comment --type experience \
  --skill helicone-debug \
  --content "Helicone Free plan 不支持 batch query，只能单条 GET" \
  --reason "调试时发现"
```

### 搜索 / 读取示例

```bash
blade memory search "Python 偏好" --scope user --limit 5
blade memory list --scope user --limit 20
blade memory get 42
```

---

## blade session

用于跨会话查找信息和文件。**`--from` / `--to` 均为 `YYYY-MM-DD` 日期格式**，例如 `2025-05-20`。

### 列出历史会话

```bash
# 最近 20 个会话
blade session list

# 查看特定时间段
blade session list --from 2025-05-01 --to 2025-05-25

# 只看昨天的（需要知道今天日期，由 system prompt 注入）
blade session list --from 2025-05-24 --to 2025-05-24 --limit 50
```

输出每条：`<id前8位> [<状态>] <标题>  updated: <相对时间>`

### 搜索会话内容

后端做两阶段搜索：先匹配标题，再扫描最近若干会话的对话内容。

```bash
# 搜索做过 PPT 的会话
blade session search "PPT 演示文稿"

# 限定时间范围搜索
blade session search "年度报告" --from 2025-05-01

# 节省 token：只看 id + 标题
blade session search "PPT" --json --jq '.items[] | {id, intent}'
```

输出含 `match.field`（title/content）和 `snippet`（命中片段预览）。

### 查看某个会话的文件

```bash
# 列出根目录所有文件
blade session files abc12345

# 列出子目录
blade session files abc12345 --dir output/

# 节省 token：只看文件名
blade session files abc12345 --json --jq '.[] | select(.is_dir == false) | .name'
```

### 按文件名搜索（跨会话）

pattern 使用 Go `filepath.Match` 风格的 glob（与 shell 通配类似但不支持 `**` 和 `{a,b}`）：`*` 匹配除 `/` 外任意字符、`?` 匹配单字符、`[abc]` 字符集；只对**文件名**匹配，会自动递归子目录。

```bash
# 找所有 PPT 文件
blade session find-file "*.pptx"

# 找上周的 PPT（限定时间，减少扫描量）
blade session find-file "*.pptx" --from 2025-05-19 --to 2025-05-25

# 找名字包含"报告"的所有文件
blade session find-file "*报告*"

# 扩大扫描会话数（默认只扫最近 20 个）
blade session find-file "*.docx" --session-limit 50
```

输出每条：`<id前8位>/<文件路径>  (<会话标题>)`

### 把历史文件复制到当前工作目录

找到文件所在会话 ID 和路径后（来自 `find-file` 或 `files` 的结果）：

```bash
# 复制到当前目录（保留原文件名）
blade session copy-file abc12345 "output/年度报告.pptx"

# 指定输出路径
blade session copy-file abc12345 "output/年度报告.pptx" --out ./report.pptx
```

成功输出：`copied to: ./年度报告.pptx`

### 典型工作流：找到历史文件并复用

```bash
# 1. 搜索相关会话（关键词 + 时间范围）
blade session search "年度报告 PPT" --from 2025-05-01 --json --jq '.items[] | {id, intent}'

# 2. 查看目标会话的文件列表
blade session files <session-id> --json --jq '.[] | select(.is_dir==false) | .path'

# 3. 把文件拷过来
blade session copy-file <session-id> "<文件路径>"

# 或者直接用 find-file 一步搜索
blade session find-file "*.pptx" --from 2025-05-01
# 然后 copy-file
```

---

## blade deploy

把当前会话开发的应用部署成独立、长期运行的线上实例（不受沙盒 30 分钟回收影响）。仅用于「应用开发」类场景。

发布前在应用目录写清单 `blade-app.yaml`（类似 `package.json`）。`blade deploy` 会从当前目录向上查找 `blade-app.yaml`，找到的目录就是要发布的目录。应用目录可以在 `/root` 下的任意位置，不必在会话工作区内。

清单字段：

- `name`：应用显示名（必填）。上线后作为图标名和标题展示
- `start`：启动命令（必填）。在 `blade-app.yaml` 所在目录下执行，应用须监听 `0.0.0.0:<port>`
- `port`：监听端口（必填）。应用在容器内监听的端口号
- `icon`：图标 emoji（可选，默认 🧩）
- `include`：文件白名单（可选，glob 列表）。只打包匹配的文件，不写则打包整个目录
- `exclude`：文件黑名单（可选，glob 列表）。排除匹配的文件
- `version`：清单版本（可选，默认 1）。控制 YAML 的解析版本
- `volumes`：持久化目录（可选，相对路径列表）。重新部署后数据仍保留，适用于 SQLite 等场景

```yaml
name: 报销审批助手
start: python app.py
port: 8080
icon: "📋"
volumes:
  - data
```

---

## blade bg

后台任务使用任务 ID（`BG01`、`BG02`），不要把 `.agent/bg_tasks` 路径展示给用户。

```bash
# 列出后台任务，获取任务 ID
blade bg list --json

# 查看任务状态，包含 status、pid、pgid、exit_code、recent_output
blade bg status BG01 --json

# 读取受控长度日志，由你根据日志判断下一步
blade bg logs BG01 --tail 80 --json

# 停止不再需要的任务
blade bg stop BG01 --json
```

- CLI 不做日志总结，也不做失败原因分析；你根据 JSON 和日志判断。
- `pid` / `pgid` 默认返回，便于需要时用 `ps`、`lsof`、`kill` 排查和控制进程。
- 只有排查 runtime 内部协议时才使用 `--debug`，例如 `blade bg status BG01 --debug --json`。
- 不要默认直接读取 `.agent/bg_tasks`、`combined.log`、`status.json`、`exitcode`。

然后：

```bash
blade deploy              # 发布/更新，输出访问地址（转告用户）
blade deploy status       # 查看当前会话应用的发布状态
blade deploy logs         # 查看运行日志（默认最近 100 行）
blade deploy logs --tail 200  # 查看最近 200 行日志
blade undeploy            # 下线
```

- 无需传任何参数，会自动从当前目录向上找 `blade-app.yaml` 并识别当前会话。
- 再次 `blade deploy` 即更新线上版本：系统先确认新版本在声明端口就绪，再替换旧版本，更新过程不中断旧应用。
- 发布容器只运行一条 `start` 命令：前端要先构建静态产物（不要用 dev server），前后端分离时建议前端构建后交后端统一托管（单进程、单端口）。
- 默认打包 `blade-app.yaml` 所在目录（含已装依赖，无需重装）；只发布部分文件可在清单加 `include`（glob 列表）。
- 用户也可在「我发布的应用」页面查看 / 下线所有已发布应用。

---

## 用 --jq 节省 token

只关心字段时不要拉全部 JSON 进上下文。例：

```bash
# 不好：全 JSON 进对话（~800 token）
blade memory list --json

# 好：只取 topic（~30 token）
blade memory list --json --jq '.items[] | .topic' | sort -u

# 好：session search 只取 id + intent + snippet
blade session search "PPT" --json --jq '.items[] | {id: .id[:8], intent, snippet: .match.snippet.text}'
```

---

## 错误码

| 退出码 | 含义       | 处理                                   |
|--------|------------|----------------------------------------|
| 0      | 成功       | -                                      |
| 2      | 参数错误   | 检查 flag 拼写、日期格式（YYYY-MM-DD） |
| 4      | 鉴权/配置错 | 检查 BLADE_API_URL / BLADE_API_TOKEN，沙盒内通常不会出现 |
| 5      | 服务器错   | 后端日志，必要时上报                   |
| 6      | 网络错     | 后端不可达，检查 URL 与网络            |

---

## 写入记忆的判断指南

- 用户主动说"记住 X" → write
- 用户纠正智能体之前的输出 → write 一条 feedback，`type=feedback`
- 你（智能体）通过任务总结出了一条有复用价值的经验 → write 一条 experience，`type=experience`
- **不要**为每次平凡的对话写记忆，记忆应有"将来还会用到"的复用价值
- **不要**用本 CLI 修改/删除旧记忆，写入新记忆即可（旧记忆由用户在 Web 维护）

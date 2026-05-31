---
name: builtin/multica_cli
description: >
  Multica CLI 用法手册。用户要安装或配置 Multica、本机 daemon、工作区、项目、任务、智能体、
  技能、团队、autopilot、附件、运行时，或需要排查任务执行日志时，先读本 skill，再用
  `multica` 命令开展工作。
summary: "使用 multica 命令管理 Multica 工作台"
---

# Multica CLI

`multica` 是 Multica 的命令行工具，用于本机登录、daemon 管理、工作区管理、任务协作和智能体运行时管理。

## 总原则

- 读操作可以直接执行；写操作先确认目标工作区和目标对象。
- 多数命令支持 `--output json`，自动化时优先使用 JSON。
- 每条命令只作用于一个 workspace。workspace 解析顺序：`--workspace-id` > `MULTICA_WORKSPACE_ID` > 当前 profile 的默认 workspace。
- 日常切换 workspace 用 `multica workspace switch <id|slug>`；脚本中用 `--workspace-id <id>` 更明确。
- 不要把 token 或密钥放进命令参数。token 登录使用 `multica login --token=` 触发交互输入。
- 长描述、长评论优先用文件或 stdin，避免 shell 转义问题。

## 初始化与健康检查

```bash
multica version
multica auth status
multica workspace list --output json
multica workspace get --output json
multica daemon status --output json
multica runtime list --output json
```

未安装时：

```bash
brew install multica-ai/tap/multica
```

一键配置云端：

```bash
multica setup
```

一键配置自托管：

```bash
multica setup self-host
multica setup self-host --server-url https://api.example.com --app-url https://app.example.com
```

分步登录和启动：

```bash
multica login
multica login --token=
multica daemon start
multica daemon status
```

daemon 排查：

```bash
multica daemon status --output json
multica daemon logs -n 100
multica daemon logs -f
multica daemon restart
multica daemon disk-usage --by-workspace --output json
```

## 配置与 profile

```bash
multica config show
multica config set server_url https://api.example.com
multica config set app_url https://app.example.com
multica config set workspace_id <workspace-id>
multica setup self-host --profile staging --server-url https://api-staging.example.com --app-url https://staging.example.com
multica daemon start --profile staging
```

需要多个环境隔离时使用 `--profile <name>`，每个 profile 有独立配置、daemon 状态和 workspace root。

## Workspace

```bash
multica workspace list
multica workspace list --full-id
multica workspace list --output json
multica workspace get <workspace-id|slug|prefix> --output json
multica workspace switch <workspace-id|slug|prefix>
multica workspace member list <workspace-id|slug|prefix> --output json
multica workspace update <workspace-id|slug|prefix> --name "新名称" --output json
```

更新多行说明时优先用 stdin：

```bash
multica workspace update <workspace> --description-stdin
multica workspace update <workspace> --context-stdin
```

## 用户与成员 ID

分派给人类用户时，用 workspace member 的 `user_id`。查看当前默认 workspace 的成员：

```bash
multica workspace member list
multica workspace member list --output json
```

查看指定 workspace 的成员：

```bash
multica workspace member list <workspace-id|slug|prefix> --output json
```

表格输出的 `USER ID`，或 JSON 输出里的 `user_id`，就是 `issue create --assignee-id` / `issue assign --to-id` 要用的用户 ID。查看当前登录用户自己的 ID：

```bash
multica user profile get
multica user profile get --output json
```

分派对象不只人类用户，也可以是 Agent 或 Squad。分别用这些命令查 ID：

```bash
multica workspace member list --output json  # 人类成员：user_id
multica agent list --output json             # Agent：id
multica squad list --output json             # Squad：id
```

## Issue

常用状态：`backlog`、`todo`、`in_progress`、`in_review`、`done`、`blocked`、`cancelled`。

```bash
multica issue list
multica issue list --status in_progress --limit 20 --output json
multica issue search "登录问题" --output json
multica issue get <issue-id-or-key> --output json
```

创建任务：

```bash
multica issue create \
  --title "修复登录失败" \
  --description-file issue.md \
  --priority high \
  --assignee-id <agent-id> \
  --project <project-id> \
  --output json
```

更新和分派：

```bash
multica issue update <issue-id> --title "新标题" --priority urgent --output json
multica issue assign <issue-id> --to "Agent Name" --output json
multica issue assign <issue-id> --to-id <agent-id> --output json
multica issue assign <issue-id> --unassign --output json
multica issue status <issue-id> in_review
```

分派细节：

- `--assignee "名称"` / `--to "名称"` 按名称模糊匹配，可匹配 member、agent、squad；名字重名时会报 ambiguous，需要换更精确的名称或用 ID。
- `--assignee-id <uuid>` / `--to-id <uuid>` 按规范 UUID 精确分派，脚本和自动化优先用 ID。
- 创建时分派用 `issue create --assignee ...` 或 `--assignee-id ...`；已有任务改分派用 `issue assign <issue-id> --to ...` 或 `--to-id ...`。
- `--assignee` 与 `--assignee-id` 互斥；`--to` 与 `--to-id` 互斥；取消分派用 `--unassign`，不能和 `--to` / `--to-id` 同时使用。
- issue ID 可以用 UUID，也可以用表格里显示的 key，例如 `MUL-123`。

分派给人类成员：

```bash
multica workspace member list --output json
multica issue create --title "处理客户反馈" --assignee-id <user_id> --output json
multica issue assign <issue-id> --to-id <user_id> --output json
```

分派给 Agent：

```bash
multica agent list --output json
multica issue create --title "修复登录失败" --assignee "Agent Name" --output json
multica issue assign <issue-id> --to-id <agent-id> --output json
```

分派给 Squad：

```bash
multica squad list --output json
multica issue create --title "实现设置页" --assignee-id <squad-id> --output json
multica issue assign <issue-id> --to "Squad Name" --output json
```

附件：

```bash
multica issue create --title "分析合同" --attachment ./contract.pdf --output json
multica issue comment add <issue-id> --content-file comment.md --attachment ./screenshot.png --output json
multica attachment download <attachment-id> --output-dir .
```

评论与线程：

```bash
multica issue comment list <issue-id> --output json
multica issue comment list <issue-id> --recent 20 --output json
multica issue comment list <issue-id> --thread <comment-id> --tail 30 --output json
multica issue comment add <issue-id> --content-file comment.md --output json
multica issue comment add <issue-id> --parent <comment-id> --content-file reply.md --output json
```

订阅：

```bash
multica issue subscriber list <issue-id> --output json
multica issue subscriber add <issue-id> --user "Agent Name" --output json
multica issue subscriber remove <issue-id> --user "Agent Name" --output json
```

执行历史：

```bash
multica issue runs <issue-id>
multica issue runs <issue-id> --full-id --output json
multica issue run-messages <task-id> --issue <issue-id> --output json
multica issue run-messages <task-id> --issue <issue-id> --since 42 --output json
multica issue rerun <issue-id> --output json
multica issue cancel-task <task-id> --issue <issue-id> --output json
```

metadata 只写长期有复用价值的信息，例如 PR URL、部署 URL、阻塞原因：

```bash
multica issue metadata list <issue-id>
multica issue metadata get <issue-id> --key pipeline_status
multica issue metadata set <issue-id> --key pipeline_status --value waiting_review
multica issue metadata set <issue-id> --key pr_number --value 482
multica issue metadata delete <issue-id> --key pipeline_status
```

不要把一次性日志、大段调查笔记、密钥、评论副本写入 metadata。

## Project

```bash
multica project list --output json
multica project list --status in_progress --output json
multica project get <project-id> --output json
multica project create --title "本周迭代" --description "..." --status planned --lead "Agent Name" --output json
multica project update <project-id> --status in_progress --output json
multica project status <project-id> completed
multica project delete <project-id> --output json
```

项目资源：

```bash
multica project resource list <project-id> --output json
multica project resource add <project-id> --type github_repo --url https://github.com/org/repo --label "主仓库" --output json
multica project resource remove <project-id> <resource-id>
```

## Agent

先查 runtime，再创建 agent：

```bash
multica runtime list --output json
multica agent list --output json
multica agent get <agent-id> --output json
```

创建：

```bash
multica agent create \
  --name "代码助手" \
  --description "处理代码任务" \
  --instructions "按团队规范完成任务并在 issue 中汇报。" \
  --runtime-id <runtime-id> \
  --model <model-id> \
  --visibility workspace \
  --max-concurrent-tasks 3 \
  --output json
```

从模板创建：

```bash
multica agent create --name "代码审查" --runtime-id <runtime-id> --from-template code-reviewer --output json
```

更新与归档：

```bash
multica agent update <agent-id> --instructions "新指令" --output json
multica agent archive <agent-id> --output json
multica agent restore <agent-id> --output json
multica agent tasks <agent-id> --output json
multica agent avatar <agent-id> --file avatar.png --output json
```

环境变量属于敏感信息，优先用文件或 stdin：

```bash
multica agent update <agent-id> --custom-env-file secrets.json --output json
multica agent update <agent-id> --custom-env-stdin --output json
```

技能分配：

```bash
multica skill list --output json
multica agent skills list <agent-id> --output json
multica agent skills set <agent-id> --skill-ids <skill-id-1>,<skill-id-2> --output json
```


## Squad

```bash
multica squad list --output json
multica squad get <squad-id> --output json
multica squad create --name "交付小队" --leader <agent-id> --description "..." --output json
multica squad update <squad-id> --instructions "..." --output json
multica squad member list <squad-id> --output json
multica squad member add <squad-id> --member-id <agent-id> --type agent --role member --output json
multica squad member remove <squad-id> --member-id <agent-id> --type agent
multica squad delete <squad-id>
```

## Autopilot

Autopilot 用于定时或触发式派发智能体任务。

```bash
multica autopilot list --output json
multica autopilot get <autopilot-id> --output json
multica autopilot create \
  --title "每日任务巡检" \
  --description "检查待处理任务并给出优先级建议。" \
  --agent "Agent Name" \
  --mode create_issue \
  --priority medium \
  --output json
multica autopilot trigger-add <autopilot-id> --cron "0 9 * * 1-5" --timezone "Asia/Shanghai" --output json
multica autopilot trigger <autopilot-id> --output json
multica autopilot runs <autopilot-id> --output json
multica autopilot update <autopilot-id> --status paused --output json
multica autopilot delete <autopilot-id>
```

## Repo checkout

`repo checkout` 主要给 daemon 任务里的 agent 使用，需要 daemon 注入环境变量。

```bash
multica repo checkout https://github.com/org/repo.git
multica repo checkout https://github.com/org/repo.git --ref main
```

它会通过 daemon 的 bare clone cache 在当前工作目录创建 worktree。

## 排查清单

### "命令不知道作用在哪个工作区"

```bash
multica workspace list --output json
multica workspace get --output json
multica workspace switch <workspace-id|slug>
```

### "智能体没有执行任务"

```bash
multica daemon status --output json
multica runtime list --output json
multica agent get <agent-id> --output json
multica issue get <issue-id> --output json
multica issue runs <issue-id> --output json
multica daemon logs -n 100
```

重点检查 daemon 是否 running、runtime 是否存在、agent 是否绑定 runtime、issue 是否已分派、任务是否 queued/running/failed。

### "任务执行失败或卡住"

```bash
multica issue runs <issue-id> --full-id --output json
multica issue run-messages <task-id> --issue <issue-id> --output json
multica daemon logs -n 200
```

根据 run messages 判断失败原因；需要重跑时使用 `multica issue rerun <issue-id>`，需要中断时使用 `multica issue cancel-task <task-id> --issue <issue-id>`。

## 汇报模板

完成操作后按以下信息汇报：

- 已操作对象：workspace / issue / project / agent / runtime 的名称或 ID
- 当前状态：例如 daemon running、issue in_progress、agent active
- 后续动作：例如等待执行、查看 run messages、补充任务描述、重跑任务

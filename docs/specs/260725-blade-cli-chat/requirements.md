# 需求文档：Blade CLI 会话测试

## 简介

为 Codex、Claude Code 等代码智能体和 Blade Agent 开发者提供一组可脚本化的 `blade` CLI 命令，使调用方能够像 WebUI 用户一样创建会话、发送普通文字消息、等待一轮对话结束，并检查会话历史和 workspace 产物。

本功能的核心用途是在 Solution 和 Skill 开发过程中自动测试 Blade Agent。CLI 复用 WebUI 当前的 Socket.IO 对话协议，不新增一套 REST 对话入口；对话完成后直接读取服务端已经聚合完成的历史消息条目，不在 CLI 内聚合 token 或 patch。

## 关键决策

- **D-01 命令模型**：参考 Paseo CLI，使用 `run / send / wait / stop`。`run` 和 `send` 默认阻塞，`-d, --detach` 显式表示“确认运行已启动后脱离等待”。
- **D-02 消息语义**：只有 `send`，没有 `answer`。Ask User Question 的后续输入仍是一条普通文字消息。
- **D-03 通信分工**：Socket.IO 负责发送、停止和运行终止通知；REST 负责创建会话、上传资源、查询状态和获取聚合历史。
- **D-04 不做本地聚合**：CLI 忽略流式 token、patch 和 tool result；运行结束后读取 `GET /api/sessions/{id}/messages`。
- **D-05 普通交互模式**：CLI 模拟 WebUI 对话，`chat:send` 不启用 `headless`。因此保留 Ask User Question、多轮对话和 Solution 的正常行为。
- **D-06 命令分工**：保留 `blade session history/files/copy-file` 的既有语义；新增模仿常见 `tree` 命令的 `session tree`，并新增与 `copy-file` 对称的 `copy-dir`。不新增重复的 `chat result` 或 `session download`。
- **D-07 本地资源**：`chat run` 支持本地 Solution、本地 Skill 和 workspace 文件；已有 session 支持继续上传 Skill 和 workspace 文件。
- **D-08 输出约定**：默认输出简洁 Markdown；`--json` 和 `--jq` 沿用 Blade CLI 现有约定。
- **D-09 产物闭环**：workspace tree、单文件下载和目录下载均为首版必做能力。CLI 复用现有 `ls`、文件下载和目录压缩下载 API，使调用方能够取得 `.pptx` 等二进制成果并在本地 review。
- **D-10 连接信息**：CLI 只读取沙盒既有的 `BLADE_API_URL` 和 `BLADE_API_TOKEN` 环境变量，不新增登录、配置保存或 PAT 获取能力；任一变量缺失时，在联网前报错并指出缺失的变量名。

## 需求

### 需求 1 - 创建会话并运行第一轮对话

**用户故事：** 作为代码智能体，我想通过一条命令创建 Blade Agent 会话并发送 prompt，以便自动测试一个完整场景。

#### 验收标准

1. 当执行 `blade chat run <PROMPT>` 时，CLI 应创建普通交互式 session，并将 `<PROMPT>` 作为第一条用户文字消息发送。
2. 当未指定 `--detach` 时，CLI 应等待本轮结束，再读取服务端聚合消息并输出结果。
3. 当指定 `-d` 或 `--detach` 时，CLI 应确认本轮已经启动，再输出 `session_id` 并退出。
4. 当命令返回时，无论阻塞或后台模式，输出中都应该包含完整 `session_id`。
5. 当 prompt 为空时，CLI 应在发起网络请求前返回参数错误。

### 需求 2 - 多轮发送普通消息

**用户故事：** 作为代码智能体，我想向已有 session 持续发送文字，以便模拟真实用户完成多轮对话。

#### 验收标准

1. 当执行 `blade chat send <SESSION_ID> <PROMPT>` 时，CLI 应向指定 session 发送一条普通文字消息。
2. 当上一轮因 Ask User Question 暂停时，下一次 `chat send` 应继续发送普通文字，不引入 `answer` 命令或客户端回答类型。
3. 当 session 已有正在运行的对话时，CLI 应返回明确错误，不得并发启动第二轮。
4. `chat send` 应与 `chat run` 使用相同的默认阻塞和 `--detach` 语义。

### 需求 3 - 等待后台运行

**用户故事：** 作为代码智能体，我想先后台启动一轮，再按 session ID 等待并取得结果，以便并行组织测试工作。

#### 验收标准

1. 当执行 `blade chat wait <SESSION_ID>` 且 session 正在运行时，CLI 应等待当前轮次结束。
2. 当 session 已处于终态时，`chat wait` 应立即读取并输出最后一轮聚合消息。
3. 当 session 尚未运行且没有可输出的轮次时，CLI 应返回明确错误，而不是无限等待。
4. Socket.IO 意外断开时，CLI 应使用 REST session 状态轮询兜底。
5. 等待超时只应结束本地 CLI，不应自动停止服务端运行。

### 需求 4 - 停止运行

**用户故事：** 作为代码智能体，我想停止指定 session 当前正在执行的一轮，以便终止失控或不再需要的测试。

#### 验收标准

1. 当执行 `blade chat stop <SESSION_ID>` 时，CLI 应发送现有 `chat:stop` 事件并等待 ack。
2. 当指定 `--wait` 时，CLI 应继续等待 session 进入终态。
3. 停止操作不应删除 session、历史或 workspace。

### 需求 5 - 使用本地 Solution

**用户故事：** 作为 Solution 开发者，我想直接上传本地 Solution 并创建测试 session，以便在发布前验证开发中的内容。

#### 验收标准

1. `blade chat run` 应支持 `--solution <LOCAL_DIRECTORY>` 上传本地 Solution。
2. `blade chat run` 应支持 `--solution-id <ID>` 使用服务端已有 Solution。
3. `--solution` 与 `--solution-id` 应互斥。
4. 当 Solution 包含多个 BizRole 时，CLI 应支持 `--biz-role <ID>`；服务端要求选择但未提供时，CLI 应原样给出可行动的错误。
5. 本地 Solution 应在 session 创建前上传为临时 asset，并通过 `session_solution_asset_id` 绑定到新 session。
6. 首版本地 Solution 只保证 UTF-8 文本文件上传；包含二进制文件时应在本地校验阶段明确报错。

### 需求 6 - 使用本地 Skill

**用户故事：** 作为 Skill 开发者，我想把本地 Skill 上传到测试 session，以便在开发过程中直接验证。

#### 验收标准

1. `blade chat run` 应支持可重复的 `--skill <LOCAL_DIRECTORY>`。
2. CLI 应先创建 session、上传全部 Skill，再发送第一条 prompt。
3. 已有 session 应支持 `blade session upload-skill <SESSION_ID> <SKILL_DIRECTORY>`。
4. 成功输出应与服务端实际响应一致，包含 `name`、`skill_dir`、`file_count` 和 `overwritten`。
5. 首版本地 Skill 只保证 UTF-8 文本文件上传。

### 需求 7 - 上传 workspace 文件

**用户故事：** 作为代码智能体，我想在运行前或多轮对话期间向 session workspace 上传本地文件，以便测试文件驱动的任务。

#### 验收标准

1. `chat run` 和 `chat send` 应支持可重复的 `--file <LOCAL_PATH[=WORKSPACE_PATH]>`。
2. 已有 session 应支持 `blade session upload <SESSION_ID> <LOCAL_PATH> [--to <WORKSPACE_PATH>]`。
3. 文件上传应支持二进制内容；目录上传应递归保留相对路径。
4. 当目标名称冲突时，首版应遵循现有服务端的自动去重命名行为，并输出实际写入路径。
5. 所有随命令上传的文件应在该轮 prompt 发送前完成；上传失败时不得发送 prompt。

### 需求 8 - 获取 workspace tree

**用户故事：** 作为代码智能体，我想查看 session workspace 的目录树，以便验证 Agent 创建了哪些产物。

#### 验收标准

1. 既有 `blade session files <SESSION_ID>` 应保持单层目录列表语义不变。
2. CLI 应提供 `blade session tree <SESSION_ID> [WORKSPACE_PATH]`，递归调用现有 `ls` API 并输出树形结果。
3. `-L, --level <N>` 应像常见 `tree` 命令一样限制最大显示层级；默认值为 `4`，`0` 表示不限制。
4. CLI 不应承诺显示服务端 `ls` API 已过滤的隐藏或平台内部文件。
5. `--json` 应输出扁平、稳定的文件条目数组，便于代码智能体处理。

### 需求 9 - 下载 workspace 文件和目录

**用户故事：** 作为代码智能体，我想把 session 产物下载到本地，以便继续检查或运行测试。

#### 验收标准

1. 既有 `blade session copy-file <SESSION_ID> <FILE_PATH>` 应继续用于下载单个文件。
2. CLI 应新增 `blade session copy-dir <SESSION_ID> <DIR_PATH>`，复用已有目录压缩下载 API。
3. 未指定 `--out` 时，CLI 应在当前目录选择安全且不冲突的输出名称。
4. 默认不得覆盖本地已有文件。
5. `.pptx`、图片、压缩包等二进制 workspace 产物应保持字节一致，下载后可以被本地工具正常打开或校验。

### 需求 10 - 聚合历史与 Markdown 输出

**用户故事：** 作为代码智能体，我想直接获得服务端聚合后的 AI 消息，以便用较少上下文判断测试结果。

#### 验收标准

1. 阻塞的 `chat run/send/wait` 应在运行结束后调用 `GET /api/sessions/{id}/messages`。
2. 默认只输出目标轮次中的 AI message，不输出本地收集的流式 patch。
3. 工具调用应渲染为 `tool call: <description>`，不输出完整工具参数。
4. 最终普通文本应保持 Markdown；Ask User Question 的问题和选项应渲染为 Markdown 文本与列表。
5. 如需查看原始完整会话，调用方继续使用既有 `blade session history <SESSION_ID>`。

### 需求 11 - 状态、错误和退出码

**用户故事：** 作为脚本调用方，我想获得稳定状态和退出码，以便可靠地编排测试。

#### 验收标准

1. CLI 应区分 Socket.IO `chat:end.status` 与 REST session 状态，不得把 `paused` 和 `waiting_for_input` 当作同一协议字段。
2. 对外输出可将 `chat:end.status=paused` 规范化为 session 状态 `waiting_for_input`。
3. `completed` 和 `waiting_for_input` 应视为命令成功。
4. `failed` 应返回服务错误；非预期 `interrupted` 应返回非零。
5. 退出码应复用现有 Blade CLI 约定：成功 `0`、输入错误 `2`、鉴权/配置错误 `4`、服务错误 `5`、网络错误 `6`。
6. 等待超时使用 `124`，用户中断使用 `130`，且不得与既有错误码冲突。

### 需求 12 - Socket.IO 协议兼容

**用户故事：** 作为 Blade 平台维护者，我希望 CLI 与 WebUI 使用同一套发送协议，以便避免维护两套聊天入口。

#### 验收标准

1. CLI Socket.IO handshake 应携带当前 API token。
2. CLI 应声明 `sdk=blade-cli` 和真实 CLI `sdk_version`，满足服务端客户端身份要求。
3. CLI 应等待 `session:subscribe` 成功后再发送 `chat:send`。
4. CLI 应监听并按 session ID 过滤 `chat:start`、`chat:end`、`chat:error` 和 `system:error`。
5. `chat stop` 应支持 Socket.IO ack。
6. Socket.IO 客户端实现应兼容项目 Go 1.22 基线和服务端 Engine.IO v4，不得仅用裸 WebSocket 冒充 Socket.IO。

### 需求 13 - 读取连接环境变量

**用户故事：** 作为在沙盒中调用 Blade CLI 的代码智能体，我想直接复用平台注入的连接环境变量，以便无需额外登录或配置。

#### 验收标准

1. CLI 应从 `BLADE_API_URL` 读取 Blade Server 服务根地址，并从 `BLADE_API_TOKEN` 读取 PAT。
2. Backend URL 应为服务根地址，不带 `/api`；CLI 不负责发现或推断 URL。
3. CLI 不应提供登录、本地凭据保存或 PAT 获取流程。
4. 当缺少 `BLADE_API_URL` 时，所有需要访问后端的命令应在联网前返回配置错误，并明确提示设置 `BLADE_API_URL`。
5. 当缺少 `BLADE_API_TOKEN` 时，所有需要访问后端的命令应在联网前返回配置错误，并明确提示设置 `BLADE_API_TOKEN`。
6. 错误、日志和正常输出均不得显示 `BLADE_API_TOKEN` 的值。
7. 验收脚本应直接使用测试环境预先注入的 `BLADE_API_URL` 和 `BLADE_API_TOKEN`，不在脚本内登录、创建或查询 PAT。

## 必须跑通的验收命令

实现必须提供 `scripts/test_blade_chat_cli.sh`，连接测试环境预先启动的真实 Blade Server，并逐条执行本节命令。CI 可以为服务端配置确定性测试模型，人工验收也可以使用测试环境已有模型；无论模型来源如何，CLI、REST、Socket.IO、session、sandbox、聚合历史和 workspace 文件传输都必须走真实实现。脚本不负责启动或重启服务端。

测试夹具固定放在：

```text
cli/testdata/chat/
├── solution/              # 含 mock-reviewer BizRole
├── skill/                 # 要求把摘要写入 output/summary.md
├── input/source.txt
└── make_mock_pptx.py      # 可供确定性测试模型通过工具调用生成有效 PPTX
```

公共准备：

```bash
cd <blade-agent-repo>
cd cli && make build && cd ..

BLADE=./cli/dist/blade
TEST_OUTPUT="$(mktemp -d)"
: "${BLADE_API_URL:?测试环境必须预先注入 BLADE_API_URL}"
: "${BLADE_API_TOKEN:?测试环境必须预先注入 BLADE_API_TOKEN}"
```

`BLADE_API_URL` 和 `BLADE_API_TOKEN` 由测试环境注入；脚本不得自行登录或查询 PAT。

### 场景 A - 缺失连接环境变量时立即报错

```bash
set +e
env -u BLADE_API_URL -u BLADE_API_TOKEN \
  $BLADE chat run '这条消息不应被发送。' \
  >"$TEST_OUTPUT/missing-env.txt" 2>&1
MISSING_ENV_STATUS=$?
set -e

test "$MISSING_ENV_STATUS" -eq 4
rg -q 'BLADE_API_URL' "$TEST_OUTPUT/missing-env.txt"
rg -q 'BLADE_API_TOKEN' "$TEST_OUTPUT/missing-env.txt"
! rg -Fq "$BLADE_API_TOKEN" "$TEST_OUTPUT/missing-env.txt"
```

后续命令全部直接使用公共准备阶段保留的两个环境变量。

### 场景 B - 默认阻塞并读取聚合历史

必须原样使用以下 prompt：

```bash
$BLADE chat run '请只回复“CLI 对话测试通过”。不要调用任何工具。' \
  | tee "$TEST_OUTPUT/basic.txt"

rg -q 'session_id:' "$TEST_OUTPUT/basic.txt"
rg -q 'status: completed' "$TEST_OUTPUT/basic.txt"
rg -q 'CLI 对话测试通过' "$TEST_OUTPUT/basic.txt"
```

### 场景 C - `-d` 后台启动，再独立等待

```bash
SESSION_ID="$(
  $BLADE chat run \
    '请在 workspace 创建 output/detached.txt，内容必须是 detached run completed，然后回复已完成。' \
    -d --jq '.session_id'
)"

test -n "$SESSION_ID"
$BLADE chat wait "$SESSION_ID" | tee "$TEST_OUTPUT/detached.txt"
rg -q 'status: completed' "$TEST_OUTPUT/detached.txt"
```

长参数也必须可用：

```bash
$BLADE chat send "$SESSION_ID" \
  '请把 output/detached.txt 的内容改为 long detach flag completed。' \
  --detach
$BLADE chat wait "$SESSION_ID"
```

### 场景 D - Ask User Question 仍通过 `send` 回答

```bash
ASK_SESSION="$(
  $BLADE chat run \
    '在继续之前，请使用 AskUserQuestion 询问我选择蓝色还是绿色主题。' \
    --jq '.session_id'
)"

$BLADE chat send "$ASK_SESSION" \
  '蓝色。请把选择写入 output/theme.txt，然后结束。' \
  | tee "$TEST_OUTPUT/ask-user.txt"

rg -q 'status: completed' "$TEST_OUTPUT/ask-user.txt"
```

这个场景不得调用不存在的 `answer` 命令，也不得发送专用回答 payload。

### 场景 E - 本地 Solution、Skill 和 workspace 文件

```bash
ASSET_SESSION="$(
  $BLADE chat run \
    '读取 input/source.txt，并严格按本地 Skill 的要求生成 output/summary.md。' \
    --solution ./cli/testdata/chat/solution \
    --biz-role mock-reviewer \
    --skill ./cli/testdata/chat/skill \
    --file ./cli/testdata/chat/input/source.txt=input/source.txt \
    -d --jq '.session_id'
)"

$BLADE chat wait "$ASSET_SESSION"
$BLADE session tree "$ASSET_SESSION" \
  | tee "$TEST_OUTPUT/files.txt"
rg -q 'output/summary.md' "$TEST_OUTPUT/files.txt"
```

### 场景 F - 生成、发现并下载 PPT 成果

必须原样使用以下 prompt：

```bash
PPT_SESSION="$(
  $BLADE chat run \
    '请制作一份 3 页的“CLI Mock Review”演示文稿，包含封面、进展、下一步，并将有效的 PowerPoint 文件保存为 output/cli-mock-review.pptx。' \
    -d --jq '.session_id'
)"

$BLADE chat wait "$PPT_SESSION"
$BLADE session tree "$PPT_SESSION" --json \
  --jq '.[] | select(.path == "output/cli-mock-review.pptx")' \
  | tee "$TEST_OUTPUT/ppt-entry.json"
test -s "$TEST_OUTPUT/ppt-entry.json"

$BLADE session copy-file \
  "$PPT_SESSION" output/cli-mock-review.pptx \
  --out "$TEST_OUTPUT/cli-mock-review.pptx"

test -s "$TEST_OUTPUT/cli-mock-review.pptx"
unzip -t "$TEST_OUTPUT/cli-mock-review.pptx"
unzip -p "$TEST_OUTPUT/cli-mock-review.pptx" '\[Content_Types\].xml' \
  | rg -q 'presentationml'
```

使用确定性测试模型时，模型应通过真实 workspace 工具调用 `cli/testdata/chat/make_mock_pptx.py` 生成 PPTX；使用测试环境已有模型时，也必须由 Agent 在 workspace 中生成成果。两种方式都不能由 CLI 或测试脚本绕过 Agent 直接把结果塞入 session。

目录下载也必须跑通：

```bash
$BLADE session copy-dir "$PPT_SESSION" output \
  --out "$TEST_OUTPUT/ppt-output.zip"
unzip -t "$TEST_OUTPUT/ppt-output.zip"
```

### 场景 G - 停止运行

```bash
STOP_SESSION="$(
  $BLADE chat run \
    '启动一个持续运行的 workspace 任务，并等待任务结束后再回复。' \
    -d --jq '.session_id'
)"

$BLADE chat stop "$STOP_SESSION" --wait \
  | tee "$TEST_OUTPUT/stopped.txt"
rg -q 'status: interrupted' "$TEST_OUTPUT/stopped.txt"
```

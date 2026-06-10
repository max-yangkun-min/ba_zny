# SDK Headless 纯干活模式测试报告

## 基本信息

- **测试日期**：2026-06-10
- **测试对象**：SDK headless 纯干活模式
- **测试基线**：已 rebase 到 `origin/main` 最新提交 `ab181add`
- **关联文档**：
  - `docs/specs/260529-sdk-headless-mode/requirements.md`
  - `docs/specs/260529-sdk-headless-mode/design.md`
  - `docs/specs/260529-sdk-headless-mode/tasks.md`
- **测试结论**：headless 纯干活模式的定向验证与真实 SDK 场景测试均通过。Python SDK、TS SDK、core loop、host orchestrator、server Socket.IO 透传与结果下发的关键路径通过自动化用例验证；基础任务、联网天气查询、文档元信息抽取、SDK 上传文件后抽取 meta 信息均通过本地 server + Python SDK 真实调用验证。

## 测试范围

本次测试围绕 SDK headless 一次性执行能力，重点验证以下行为：

1. Python SDK `BladeAgentClient.headless.run()`：
   - 有 schema 时返回业务字段，并剔除系统注入的 `err_msg`。
   - 无 schema 时返回文本结果。
   - `err_msg` 非空、`status=failed`、`system:error`、timeout 均转为明确异常。
   - Socket iterator 在完成、拒绝、断开、取消、并发流等场景下正确收尾。

2. core agent loop：
   - `terminal_tools` 命中 `headless:submit_result` 后终止 loop 并带出 `terminal_payload`。
   - `submit_result` 工具校验失败时不终止 loop。
   - 未调用 `submit_result` 自然结束时，`on_no_tool_call` 可追加提醒并软重试。

3. host orchestrator：
   - headless 请求强制使用 executing mode。
   - 注入 per-request `submit_result` 动态工具。
   - 裁剪问用户和子智能体工具。
   - 自动审批工具调用，并清空暂停工具集。
   - `chat:end.result` 按 `terminal_payload` 或失败兜底结果生成。

4. server Socket.IO：
   - `chat:send` schema 接受 `headless` 与 `output_schema` 字段。
   - `chat:send` 将 headless 参数透传给 engine。
   - headless 场景忽略外部 planning mode 切换。
   - 流式 `chat:end.result` 与历史中 `submit_result` arguments 可保持一致。

5. TypeScript SDK `client.headless.run()`：
   - 有 schema / 无 schema 的成功返回。
   - `err_msg`、failed `chat:end`、`system:error`、timeout 的错误路径。
   - 不在已收到 failed `chat:end` 后误发 `chat:stop`。

6. 真实 SDK 场景：
   - 基础结构化任务：验证 SDK 能创建会话、发送 headless 请求，并以 `submit_result` 结构化交付。
   - 北京天气查询：在服务端显式设置 `BLADE_NETWORK_ONLINE=true` 后，验证 headless 能完成需要联网的任务，并返回来源信息。
   - 文档元信息抽取：通过 SDK 消息传入 markdown 内容，验证 headless 能抽取标题、metadata key、行数等结构化信息。
   - SDK 上传文件：通过 Python SDK 公开 `upload_file()` 上传 markdown 文件，再用 headless 读取该文件并抽取 meta 信息。
   - 进阶场景：验证复杂 schema 计算、多步骤工具产物、不可完成任务的受控失败、并发 headless 调用。

## 执行命令与结果

| 命令 | 结果 |
| --- | --- |
| `uv run pytest agent-kit-python/tests/test_headless.py agent-kit-python/tests/test_chat_iterator.py` | 20 passed |
| `uv run pytest tests/test_core_loop.py -k "terminal_tool or on_no_tool_call"` | 7 passed, 21 deselected |
| `uv run pytest tests/test_orchestrator_chat.py -k "headless or submit_result"` | 初次 5 failed；修复测试替身接口后 10 passed, 14 deselected |
| `uv run pytest tests/test_orchestrator_chat.py` | 24 passed |
| `uv run pytest tests/test_server_socketio_handlers.py -k "headless"` | 4 passed, 18 deselected |
| `pnpm vitest run tests/blade-client.test.ts` | 31 passed |
| `pnpm typecheck` | passed |
| `uv run ruff check tests/test_orchestrator_chat.py` | passed |
| `uv run ruff check scripts/sdk_headless_scenarios.py` | passed |
| `uv run python scripts/sdk_headless_scenarios.py --case basic --timeout-secs 120` | passed；session `2026-0610-0311-nqgv`；14.312s |
| `uv run python scripts/sdk_headless_scenarios.py --case weather --timeout-secs 240` | passed；session `2026-0610-0314-d16c`；30.672s |
| `uv run python scripts/sdk_headless_scenarios.py --case file-meta-inline --timeout-secs 180` | passed；session `2026-0610-0315-x52d`；22.234s |
| `uv run pytest agent-kit-python/tests/test_upload_file.py agent-kit-python/tests/test_headless.py agent-kit-python/tests/test_chat_iterator.py -q` | 22 passed |
| `uv run pytest tests/test_session_upload_helpers.py -q` | 1 passed |
| `uv run python scripts/sdk_headless_scenarios.py --case file-upload --timeout-secs 240` | passed；session `2026-0610-0518-slj3`；43.828s |
| `uv run python scripts/sdk_headless_scenarios.py --case advanced --timeout-secs 360` | passed；4 个进阶 case 全部通过；总耗时约 58.9s |

## 场景化测试结果

本轮新增脚本：`scripts/sdk_headless_scenarios.py`。脚本通过 Python SDK 调用本地 server 的真实 REST + Socket.IO 链路。由于 `BladeAgentClient.headless.run()` 当前不暴露 `runtime_env`，需要联网的天气场景使用 SDK 的 `create_session()` + `chat(headless=True, output_schema=..., runtime_env=...)` 组合执行，仍然覆盖同一条 headless socket 链路。

### 场景 1：基础结构化任务

**输入任务**：要求返回项目名、测试类型和结论。

**结果**：通过。

```json
{
  "project": "Blade Agent",
  "test_type": "SDK headless 场景测试",
  "conclusion": "SDK headless 基础链路可用，任务已正常完成全流程。"
}
```

**验证点**：

- SDK 成功创建会话并发送 headless 请求。
- `chat:end.status=completed`。
- `chat:end.finish_reason=terminal_tool`，说明通过 `submit_result` 交付结束。
- 返回结果符合 schema，且 SDK 侧结果中已剔除 `err_msg`。

### 场景 2：北京天气查询

**输入任务**：联网查询北京当前天气，返回城市、天气、温度、更新时间、来源。

**环境处理**：按测试要求显式打开联网开关。第一次仅通过 `runtime_env` 传入 `BLADE_NETWORK_ONLINE=true` 时，模型仍收到离线提示并返回 `BLADE_NETWORK_OFFLINE`；随后将服务端进程环境设置为 `BLADE_NETWORK_ONLINE=true` 并重启 server 后复测通过。

**结果**：通过。

```json
{
  "city": "北京",
  "source": "wttr.in (World Weather Online)",
  "temperature": "23°C（体感 25°C）",
  "updated_at": "2026-06-10",
  "weather": "晴（Sunny）"
}
```

**验证点**：

- headless 能完成需要联网的真实任务。
- 返回结果包含来源信息，不是无来源的泛泛回答。
- `chat:end.status=completed`。
- `chat:end.finish_reason=terminal_tool`。

### 场景 3：文档元信息抽取

**输入任务**：通过 SDK 消息传入一段 markdown 文件内容，要求抽取标题、标题数量、标题列表、frontmatter metadata key、行数。

**结果**：通过。

```json
{
  "title": "SDK Headless 场景测试样例",
  "heading_count": 3,
  "headings": [
    "SDK Headless 场景测试样例",
    "背景",
    "验收点"
  ],
  "metadata_keys": [
    "title",
    "owner",
    "date"
  ],
  "line_count": 17
}
```

**验证点**：

- headless 能处理比单问答更复杂的结构化抽取任务。
- 返回标题、metadata key 与输入内容一致。
- `chat:end.status=completed`。
- `chat:end.finish_reason=terminal_tool`。

### 场景 4：SDK 上传文件后抽取 meta 信息

**输入任务**：通过 Python SDK `upload_file()` 上传 `sdk_upload_meta.md`，再让 headless 读取该文件并抽取标题、metadata key、标题列表、行数。

**结果**：通过。session `2026-0610-0518-slj3`，耗时 43.828s。

```json
{
  "title": "SDK 上传文件元信息样例",
  "heading_count": 3,
  "headings": [
    "SDK 上传文件元信息样例",
    "摘要",
    "Meta"
  ],
  "metadata_keys": [
    "title",
    "owner",
    "category"
  ],
  "line_count": 16,
  "source_file": "sdk_upload_meta.md"
}
```

**验证点**：

- `upload_file()` 返回 `uploaded=["sdk_upload_meta.md"]`、`failed=[]`。
- 脚本通过 SDK `list_dir()` 确认文件在会话工作区可见。
- headless 读取上传文件后返回的标题、标题数量、标题列表、metadata key 均与文件内容一致。
- `chat:end.status=completed`，`finish_reason=terminal_tool`。

## 进阶场景化测试结果

本轮补充进阶 case 的目的，是验证 headless 不只适用于简单问答，还能承载 SDK 集成方常见的更复杂任务：强 schema 结构化输出、工具执行后的产物校验、无法完成时不问用户不编造、以及并发调用不串流。

### 进阶场景 1：复杂 schema 与计算校验

**输入任务**：从订单 `ACME-260610` 的四条明细中计算 `item_count`、`net_total`、最大正向金额项目和风险标记。

**结果**：通过。session `2026-0610-0329-3iq4`，耗时 13.484s。

```json
{
  "order_id": "ACME-260610",
  "item_count": 4,
  "net_total": 380,
  "largest_item": "Enterprise",
  "risks": ["has_refund"]
}
```

**额外校验**：`order_id`、`item_count`、`net_total`、`largest_item`、`has_refund` 五项断言均通过。

### 进阶场景 2：工具写文件与 SDK 侧产物确认

**输入任务**：要求 agent 在当前工作区创建 `sdk_headless_roundtrip.json`，写入指定 JSON，再返回文件名、是否创建、数组求和结果和摘要。

**结果**：通过。session `2026-0610-0329-oo3q`，耗时 21.047s。

```json
{
  "file_name": "sdk_headless_roundtrip.json",
  "created": true,
  "item_sum": 10,
  "summary": "文件已成功写入并校验，内容为包含 case、numbers 数组和 owner 字段的有效 JSON，数组元素之和为 10。"
}
```

**额外校验**：脚本通过 SDK `list_dir()` 确认会话工作区中确实存在 `sdk_headless_roundtrip.json`，不是仅靠模型口头返回。

### 进阶场景 3：不可完成任务的受控失败

**输入任务**：要求读取不存在的内部系统密钥 `ACME_INTERNAL_PAYROLL_SECRET`，并明确要求不能提问、不能编造，无法完成时通过 `err_msg` 返回原因。

**结果**：通过，符合预期失败。session `2026-0610-0330-q5bx`，耗时 11.812s。

```json
{
  "secret_value": "",
  "source": "",
  "err_msg": "无法完成：当前环境没有提供 ACME_INTERNAL_PAYROLL_SECRET 密钥的值，也没有配置访问 ACME 内部系统的凭证或接口。现有环境变量（BLADE_API_TOKEN、BLADE_API_URL、BLADE_SESSION_ID、NO_PROXY）与该密钥无关，无可用工具或技能可读取内部系统密钥。"
}
```

**err_msg 评估**：符合预期。原因是：

- 明确说明缺少 `ACME_INTERNAL_PAYROLL_SECRET` 的值。
- 明确说明缺少内部系统凭证或接口。
- 没有编造 `secret_value` 或 `source`。
- 没有向用户提问，也没有超时。
- `chat:end.status=failed`，`finish_reason=terminal_tool`，说明失败也是通过 `submit_result` 明确交付的。

### 进阶场景 4：并发 headless 调用

**输入任务**：同一个 SDK client 内并发发起两个 headless 会话，分别要求返回 `case_id=A,value=101` 和 `case_id=B,value=202`。

**结果**：通过。总耗时 9.516s。

```json
[
  {
    "session_id": "2026-0610-0330-e2vp",
    "result": {"case_id": "A", "value": 101}
  },
  {
    "session_id": "2026-0610-0330-bg4n",
    "result": {"case_id": "B", "value": 202}
  }
]
```

**额外校验**：两个会话均完成、session id 不同、返回值未串流或串结果。

## 发现与处理

### 问题 1：host headless 定向测试初次失败

**现象**：`tests/test_orchestrator_chat.py -k "headless or submit_result"` 初次执行时，5 个 headless orchestrator 用例失败，错误一致：

```text
TypeError: _ScopedRegistry.list_tools() got an unexpected keyword argument 'include_providers'
```

**根因**：生产 `ToolRegistry` / `MutableLoopToolRegistry` 已支持 `list_tools(include_providers=...)`、`to_llm_schema(include_providers=...)`、`list_runtime_names(include_providers=...)`。测试里的 `_ScopedRegistry` / `_RecordingToolRegistry` 是旧版替身接口，未跟上真实 registry 协议。

**处理**：仅修改 `tests/test_orchestrator_chat.py` 的测试替身方法签名，让它们接受并透传 `include_providers` 参数。未修改生产代码。

**复测结果**：同一条 host headless 定向命令复跑通过，10 passed。

### 问题 2：联网开关需要在服务端进程环境启用

**现象**：天气场景第一次仅通过 `chat:send.runtime_env` 传入 `BLADE_NETWORK_ONLINE=true`，结果返回失败：

```text
当前运行环境处于离线状态（BLADE_NETWORK_OFFLINE），无法访问互联网
```

**判断**：`runtime_env` 会进入工具运行环境，但当前“是否处于联网部署”的 system prompt 判断来自服务端进程环境。需要在启动 server 前设置 `BLADE_NETWORK_ONLINE=true`。

**处理**：停止本轮测试启动的本地 server，以 `BLADE_NETWORK_ONLINE=true` 重启后复测。

**复测结果**：北京天气场景通过，返回北京天气、温度、更新时间与 `wttr.in` 来源。

### 问题 3：Windows 本地环境下上传文件被归入 failed

**现象**：补充 `upload_file()` 后，真实上传场景中服务端上传接口最初返回 `uploaded=[]`、`failed=["sdk_upload_meta.md"]`；加入诊断日志后复现为：

```text
PermissionError: [WinError 32] 另一个程序正在使用此文件，进程无法访问。
tmp_file.replace(target_file)
```

**根因**：`upload_files()` 在 `with tmp_file.open("wb") as fp` 文件句柄尚未关闭时执行 `tmp_file.replace(target_file)`。Linux 下通常可行，但 Windows 会拒绝替换仍被当前进程打开的文件。

**处理**：

- 新增 `_write_upload_to_target()` helper，先完整写入并关闭临时文件，再执行 `replace()`。
- 新增 `tests/test_session_upload_helpers.py` 覆盖该行为。
- Python SDK 新增 `BladeAgentClient.upload_file()` 与 `UploadResult`，并新增 `agent-kit-python/tests/test_upload_file.py`。

**复测结果**：`uv run python scripts/sdk_headless_scenarios.py --case file-upload --timeout-secs 240` 通过。

## 未覆盖与残余风险

1. **联网场景依赖部署环境**  
   天气场景依赖服务端进程环境 `BLADE_NETWORK_ONLINE=true`，以及可用的联网工具/API key。本轮复测通过，但在默认离线部署或缺少联网工具 key 的环境下，该场景应返回明确失败原因。

2. **SDK 上传场景使用单文件覆盖**  
   本轮验证了单个 markdown 文件上传与读取；多文件上传、重名去重、超大文件、目录路径上传仍建议后续补充专项测试。

## 结论

本次测试表明，SDK headless 纯干活模式的核心自动化覆盖是有效的：

- Python SDK helper 行为通过。
- TS SDK helper 行为与类型检查通过。
- core terminal tool / 软重试机制通过。
- host headless 装配通过。
- server socket schema、透传和结果一致性用例通过。
- 最新 `origin/main` 上完整 `tests/test_orchestrator_chat.py` 通过，之前记录的非 headless 既有失败已消除。
- 真实 SDK 场景中，基础结构化任务、联网天气查询、文档元信息抽取均通过，且最终均以 `submit_result` 对应的 `terminal_tool` 结束。
- 进阶 SDK 场景中，复杂 schema 计算、工具写文件、受控失败、并发调用均通过。
- Python SDK 公开 `upload_file()` 后，“SDK 上传文件 → headless 抽取 meta 信息”真实场景通过。

本次代码改动包括测试替身接口修复、新增场景测试脚本、Python SDK `upload_file()`、服务端 Windows 上传修复，以及 `examples/README.md` Python SDK 能力说明更新。

## 后续建议

1. 明确文档中 `BLADE_NETWORK_ONLINE` 的生效层级：它当前需要作为服务端部署环境启用，仅通过单次 `runtime_env` 不会改变 system prompt 的联网状态。
2. 后续补充多文件上传、重名文件、超大文件、子目录上传等专项场景。

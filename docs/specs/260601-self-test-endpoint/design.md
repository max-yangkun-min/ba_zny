# 技术设计文档

## 架构概览

新增 `GET /test` 深度自检接口，用于检查 Blade Agent 的关键运行链路。实现参考 `llm-gateway` 的 `GET /test`：接口返回稳定 JSON，内部按步骤执行自检，每一步独立记录成功、失败、耗时和说明。

现有 `/api/health` 保持轻量，不做外部依赖访问。新增 `/test` 作为深度自检入口，适合发布后检查、部署平台 smoke test 和人工故障排查。

```mermaid
flowchart TD
    A[GET /test] --> B[server routes/test.py]
    B --> C[Engine.run_self_test]
    C --> D[大模型响应检查]
    C --> E[Skill Registry 连通检查]
    C --> F[内置机器自检 Skill]
    D --> G[SelfTestStep]
    E --> G
    F --> G
    G --> H[SelfTestResult]
    H --> I[JSON Response]
```

## 接口设计

### 路由

```http
GET /test
```

该路由不加 `/api` 前缀，与 `llm-gateway` 的 `GET /test` 保持一致，方便部署系统使用统一服务自检协议。

### 响应结构

```json
{
  "service": "blade-agent",
  "status": "healthy",
  "steps": [
    {
      "name": "大模型响应",
      "status": "healthy",
      "latency_ms": 1200,
      "detail": "qwen3.5 → OK"
    }
  ],
  "error": null
}
```

字段说明：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `service` | string | 固定为 `blade-agent` |
| `status` | string | 总体状态：`healthy`、`unhealthy` |
| `steps` | array | 分步骤自检结果 |
| `steps[].name` | string | 步骤名称，使用业务可读中文 |
| `steps[].status` | string | 单步骤状态：`healthy`、`unhealthy` |
| `steps[].latency_ms` | integer | 单步骤耗时毫秒 |
| `steps[].detail` | string | 通过摘要或失败原因；“内置自检 Skill”步骤必须把输入 prompt 和智能体最终返回合并在本字段内 |
| `error` | string/null | 顶层异常信息；正常按步骤失败时为 `null` |

## 服务分层设计

### server 层

新增文件：

- `server/src/blade_agent/server/routes/self_test.py`

职责：

1. 声明 `GET /test`。
2. 从 `deps.get_engine()` 获取 Engine。
3. 调用 `await engine.run_self_test()`。
4. 返回结构化 JSON。
5. 捕获顶层异常并返回 `status=unhealthy` 的自检结果。

在 `server/src/blade_agent/server/app.py` 注册该 router。

### host 层

新增文件：

- `host/src/blade_agent/host/self_test.py`

建议定义：

```python
@dataclass(frozen=True, slots=True)
class SelfTestStep:
    name: str
    status: str
    latency_ms: int
    detail: str

@dataclass(frozen=True, slots=True)
class SelfTestResult:
    service: str
    status: str
    steps: list[SelfTestStep]
    error: str | None = None
```

`Engine` 新增方法：

```python
async def run_self_test(self) -> dict[str, Any]:
    ...
```

Engine 只暴露编排入口，具体步骤函数放在 `self_test.py`，避免 `engine.py` 继续膨胀。

## 自检步骤设计

### 步骤 1：大模型响应

使用当前 Engine 已装配的 `_llm`，发送固定轻量请求。

建议逻辑：

```python
response = await asyncio.wait_for(
    engine._llm.complete(
        [{"role": "user", "content": "请只回复 OK"}],
        config=LLMRequestConfig(
            model=engine._profile.model,
            enable_thinking=False,
            context_window=engine._profile.context_window,
        ),
    ),
    timeout=30,
)
```

通过条件：

- `response["content"]` 是非空字符串；或
- `response["tool_calls"]` 是非空列表。

失败条件：

- 请求异常；
- 超时；
- 返回空内容且无工具调用；
- 返回类型不符合预期。

注意：

- 不走完整 agent loop。
- 不创建用户消息历史。
- 不依赖 session。
- 不使用真实业务提示词。

### 步骤 2：Skill Registry 连通

复用现有能力：

- `engine.get_global_skill_stats(registry_token=None)`
- `SkillRegistry.remote_configured`
- `SkillRegistry.count_installed_skills()`

建议把结果分为三类：

1. `remote_configured=false`：步骤返回 `status=unhealthy`、`detail=Skill Registry 未配置`，表示必须配置 Skill Registry 才能完成完整自检。
2. `remote_configured=true` 且 `remote_connected=true`：返回 `status=healthy`。
3. `remote_configured=true` 但 `remote_connected=false`：返回 `status=unhealthy`。

如果生产环境需要 token 才能读取安装范围，则 `detail` 应明确说明：

```text
registry 已配置，但缺少用户/系统 token，无法确认 installed skills
```

后续可通过环境变量或服务账号 token 扩展，但本次不引入新依赖和新认证体系。

### 步骤 3：内置机器自检 Skill

现有 Skill：

- `core/builtin_skills/builtin/system_smoke_test_local`
- `core/builtin_skills/builtin/system_smoke_test_registry`

当前 Skill 偏人工冒烟流程，包含用户提问、子智能体、HTML 卡片交互和文件预览检查，不适合 HTTP 自检。建议保留人工流程，新增机器可运行工具。

#### system_smoke_test_local 新增工具

工具名：

```python
run_system_self_check
```

返回 JSON：

```json
{
  "status": "healthy",
  "mode": "local",
  "detail": "输入 prompt：现在正在进行系统的自检，上一步的自检结果如下。请根据自检结果决定是使用未连接技能商店的系统冒烟测试，还是已连接技能商店的系统冒烟测试。然后返回机器可读的测试结果。\n\nRuntimeError: Skill Registry 未配置，技能商店能力不可用\n工具检查结果：\n内置系统自检完成：local 模式 4 项检查全部通过。\n检查项：\n1. tool_import：通过 - 自检工具模块已成功加载并开始执行。\n2. session_dir_injection：通过 - 已收到会话工作目录。\n3. artifact_write：通过 - 已写入自检产物。\n4. meta_ui_payload_schema：通过 - 已构造 HTML 卡片和 URL 预览所需的 _meta.ui payload。",
  "checks": [
    {"name": "tool_import", "status": "healthy"},
    {"name": "session_dir_injection", "status": "healthy"},
    {"name": "artifact_write", "status": "healthy"},
    {"name": "meta_ui_payload_schema", "status": "healthy"}
  ]
}
```

检查内容：

1. tool 文件能被导入。
2. `session_dir` 注入可用。
3. 能写入一个小型自检文件，例如 `.agent/self-test/smoke.txt`。
4. 能构造 `_meta.ui.resourceHTML` 和 `_meta.ui.resourceUri` 的最小 payload，但不要求 UI 渲染。
5. Skill 工具自身的 `detail` 只说明输入 prompt 和工具检查结果；`GET /test` 在验证工具结果后，再调用当前大模型生成智能体最终返回，并把最终返回合并进“内置自检 Skill”步骤的 `detail`。最终返回必须逐项说明以上 4 项检查的名称、通过/失败结果和简短原因，不新增 `steps` 外的专用字段。

#### system_smoke_test_registry 新增工具

同样新增 `run_system_self_check`，返回 `mode=registry`。该工具只验证本 Skill 自身工具可执行和 `_meta.ui` payload schema，不负责真实 Skill Registry 远端搜索；远端连通由步骤 2 负责。

#### /test 选择哪个 Skill

`/test` 根据“Skill Registry 连通”步骤的结果选择机器自检 Skill：

- 当“Skill Registry 连通”步骤为 `healthy` 时，调用 `builtin/系统冒烟测试-已连接技能商店`。
- 当“Skill Registry 连通”步骤为 `unhealthy` 时，调用 `builtin/系统冒烟测试-未连接技能商店`。
- 两种场景都使用统一 prompt：`现在正在进行系统的自检，上一步的自检结果如下。请根据自检结果决定是使用未连接技能商店的系统冒烟测试，还是已连接技能商店的系统冒烟测试。然后返回机器可读的测试结果。`，并在末尾追加“Skill Registry 连通”步骤的 `detail`。

这样可以让连通场景验证“已连接技能商店”的自检 Skill，同时保留无 registry 场景下的本地降级自检。

## Skill 工具调用设计

推荐不要让大模型自行选择和调用 Skill，而是在 host 自检逻辑中直接通过 `ExecutionRuntime.run_skill_tool()` 调用，保证工具链路稳定可控。工具检查通过后，再调用当前配置的大模型生成“智能体最终返回”，从而同时验证 Skill 工具执行链路和模型最终回复链路。

调用参数：

- `skill_dir`：由 `SkillRegistry` 按上述选择解析 `builtin/系统冒烟测试-已连接技能商店` 或 `builtin/系统冒烟测试-未连接技能商店` 的 `source_dir`。
- `tool_name`：`run_system_self_check`。
- `arguments`：`{"prompt": <输入 prompt>}`；`<输入 prompt>` 为统一自检 prompt 加“Skill Registry 连通”步骤的 `detail`。
- `injections`：提供 `session_dir` 指向临时自检目录。

建议临时目录：

```text
<workspace>/__self_test__/workspace
```

为了避免堆积，优先使用固定目录并覆盖文件：

```text
<workspace>/__self_test__/workspace
```

## 超时和错误处理

建议整体自检超时 60 秒，单步骤超时：

| 步骤 | 超时 |
| --- | --- |
| 大模型响应 | 30 秒 |
| Skill Registry 连通 | 20 秒 |
| 内置自检 Skill | 20 秒 |

错误处理原则：

- 单步骤异常只影响该步骤。
- 顶层异常才写入 `error`，并返回 `status=unhealthy`。
- 所有异常 detail 需要截断，避免返回过长堆栈或泄露密钥。
- 不在 detail 中输出 API Key、token、完整请求头。

## 安全考虑

1. `GET /test` 会触发真实外部请求和少量 LLM 成本，不应被高频调用。
2. 本次先保持与 `llm-gateway` 一致的公开路径，但后续可根据部署环境增加访问控制或限流。
3. 返回 detail 时必须脱敏，不输出密钥、Bearer token、Cookie、完整环境变量。
4. 内置自检 Skill 只写入自检 session workspace 下 `.agent/self-test`，不访问用户业务文件。
5. 自检提示词必须固定，不接受外部 query 作为 prompt，避免被用作任意 LLM 调用代理。

## 测试策略

### 单元测试

新增 `tests/test_self_test.py`：

- 模拟 LLM 返回 `{"content": "OK"}`，验证大模型步骤通过。
- 模拟 LLM 抛异常，验证步骤失败且接口不崩溃。
- 模拟 Registry 未配置，验证返回清晰失败 detail。
- 模拟 Skill 工具返回合法 JSON，验证步骤通过。
- 模拟 Skill 工具返回非法 JSON，验证步骤失败。

### 路由测试

新增或扩展 `tests/test_server_health.py` / 新增 `tests/test_server_self_test.py`：

- `GET /test` 返回稳定字段。
- 当 Engine 自检返回失败步骤时，HTTP 仍返回 200，响应体 `status=unhealthy`。
- 当 Engine 自检顶层异常时，HTTP 返回结构化 `status=unhealthy` 。

### Skill 工具测试

扩展现有 Skill 工具相关测试：

- `system_smoke_test_local.run_system_self_check` 返回 JSON。
- 返回 JSON 中 `status=healthy`。
- 写入 self-test artifact 到注入的 `session_dir` 下。

## 与现有代码关系

现有相关位置：

- 健康检查：`server/src/blade_agent/server/routes/health.py`
- 路由注册：`server/src/blade_agent/server/app.py`
- Engine 装配：`host/src/blade_agent/host/engine.py`
- LLM 协议：`core/src/blade_agent/core/protocols/llm.py`
- LLM 请求配置：`core/src/blade_agent/core/runtime/types.py`
- Skill Registry：`host/src/blade_agent/host/skills/registry.py`
- Engine Skill helper：`host/src/blade_agent/host/_engine_skills.py`
- Skill 执行：`host/src/blade_agent/host/execution/local.py`、`host/src/blade_agent/host/execution/session_runtime.py`
- 内置自检 Skill：`core/builtin_skills/builtin/system_smoke_test_local`、`core/builtin_skills/builtin/system_smoke_test_registry`

## 非目标

本次不做：

1. 不新增 UI 页面。
2. 不把人工 HTML 卡片交互纳入 `GET /test` 自动判定。
3. 不创建真实用户会话。
4. 不引入新的依赖包。
5. 不实现复杂鉴权或限流；如需限制访问，后续单独设计。
6. 不替换 `/api/health` 或 `/healthz`。

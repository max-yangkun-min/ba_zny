# 技术设计：Plan 进度追踪

## 架构概览

```
┌─────────────┐     PostToolUse 时机      ┌─────────────────────┐
│ agent_loop  │ ──────────────────────── → │ PlanProgressTracker │
│ (tool exec) │                           │   should_trigger()  │
└─────────────┘                           │   update_status()   │
                                          └────────┬────────────┘
                                                   │
                                    ┌──────────────┼──────────────┐
                                    ▼              ▼              ▼
                              ┌──────────┐  ┌───────────┐  ┌────────────┐
                              │ LLM call │  │ PLAN.yaml │  │   Event    │
                              │(fast/主) │  │  回写状态  │  │plan:status │
                              └──────────┘  └───────────┘  │  :update   │
                                                           └─────┬──────┘
                                                                 │
                                                      SocketBridge
                                                                 │
                                                                 ▼
                                                        ┌────────────────┐
                                                        │ PlanVisualization│
                                                        │  状态指示器更新  │
                                                        └────────────────┘
```

## PLAN.yaml Schema 扩展

现有 step 结构新增 `id` 和 `status` 字段：

```yaml
title: "功能实现计划"
objective: "实现用户认证模块"
steps:
  - id: "1"                   # NEW: 稳定标识符，由规划阶段生成
    label: "设计数据库表结构"
    skill: "DatabaseDesign"
    status: done              # NEW: pending | running | done | failed
    children:
      - id: "1.1"            # NEW: 层级编号（父.子）
        label: "创建用户表迁移"
        status: running       # NEW
      - id: "1.2"            # NEW
        label: "添加索引"
        status: pending       # NEW
  - id: "2"                   # NEW
    label: "实现 API 端点"
    skill: "APIBuilder"
    status: pending           # NEW
notes:
  - "注意兼容现有 session 表"
```

**约定**：
- `id` 字段：层级编号格式（如 `"1"`, `"1.1"`, `"2.3"`），**由代码在 PLAN.yaml 写入时自动生成**（DFS 遍历编号），不依赖 LLM 生成，确保确定性和稳定性。具体位置：`validate_plan_yaml()` 成功后、写入磁盘前，调用 `assign_step_ids(steps)` 函数为所有 step 赋值 id
- `status` 字段可选，缺失时视为 `pending`（向后兼容旧 PLAN.yaml）
- 验证规则：`status` 值必须为 `pending`、`running`、`done`、`failed` 之一
- 父节点状态由 LLM 根据子节点情况综合判断，不做自动推导
- PLAN.yaml 回写时使用 `ruamel.yaml` 的 round-trip 模式，保留注释和格式

## 模块设计

### 1. PlanProgressTracker（新模块）

**文件**：`core/src/blade_agent/core/executor/plan_progress.py`

```python
class PlanProgressTracker:
    """在 PostToolUse 时机追踪并更新 plan 执行状态"""

    def __init__(self, plan_yaml_path: str, profile: LLMProfile, event_handler, session_id: str):
        self._plan_yaml_path = plan_yaml_path
        self._profile = profile          # fast model profile（or 主 model fallback）
        self._event_handler = event_handler
        self._session_id = session_id
        self._other_tool_counter = 0     # 非优先工具累计计数器
        self._lock = asyncio.Lock()      # 串行化并发更新，防止 PLAN.yaml 读改写竞态
        self._pending_task: asyncio.Task | None = None  # 追踪当前异步任务

    # --- 优先工具：每次都触发 ---
    PRIORITY_TOOLS = {"RunSkillTool", "Agent", "Write"}

    def should_trigger(self, tool_name: str) -> bool:
        """判断是否应触发 plan 状态更新"""
        if not Path(self._plan_yaml_path).exists():
            return False
        if tool_name in self.PRIORITY_TOOLS:
            return True
        self._other_tool_counter += 1
        if self._other_tool_counter >= 3:
            self._other_tool_counter = 0
            return True
        return False

    async def update_status(self, tool_name: str, tool_input: dict, tool_result: str):
        """调用 LLM 判断状态变化 → 回写 PLAN.yaml → 发送事件

        全程 try/except：tracker 失败不应影响主 agent loop。
        使用 asyncio.Lock 保证串行化，避免并发读改写竞态。
        """
        try:
            async with self._lock:
                plan_content = read_plan_yaml(self._plan_yaml_path)
                if not plan_content:
                    return
                llm_response = await self._call_llm(plan_content, tool_name, tool_input, tool_result)
                new_statuses = parse_llm_response(llm_response)
                if not new_statuses:
                    return
                updated_yaml = apply_statuses(plan_content, new_statuses)
                write_plan_yaml_atomic(self._plan_yaml_path, updated_yaml)  # 原子写
                emit(self._event_handler, "plan:status:update", self._session_id,
                     statuses=new_statuses, plan_yaml=updated_yaml)
        except Exception:
            logger.warning("plan progress update failed", exc_info=True)

    async def finalize(self):
        """对话结束时的最终状态更新（不需要 tool 上下文）

        先等待挂起的异步更新完成，再做最终判断。
        """
        if self._pending_task and not self._pending_task.done():
            await self._pending_task
        try:
            async with self._lock:
                # 类似 update_status 但 prompt 不同：要求 LLM 做最终总结性判断
                ...
        except Exception:
            logger.warning("plan progress finalize failed", exc_info=True)

    def schedule_update(self, tool_name: str, tool_input: dict, tool_result: str):
        """非阻塞调度更新，供 agent_loop 调用"""
        self._pending_task = asyncio.create_task(
            self.update_status(tool_name, tool_input, tool_result)
        )
```

### 2. 触发机制集成

**位置**：`core/src/blade_agent/core/executor/agent_loop.py`

在现有 PostToolUse hook 调用之后，添加 plan progress 更新逻辑：

```python
# agent_loop.py 中 _execute_tool 返回后的位置
# 现有代码：PostToolUse hook 调用
result = await hook_runner.check_post_tool_use(...)

# 新增：plan progress tracking（PostToolUse 时机）
if plan_tracker and plan_tracker.should_trigger(tool_name):
    plan_tracker.schedule_update(tool_name, tool_input, tool_result)
    # schedule_update 内部使用 create_task + Lock，不阻塞主循环但保证串行写入
```

**对话结束触发**：在 `agent_loop` 函数返回前调用 `await plan_tracker.finalize()`（同步 await，先等挂起的异步任务完成，再做最终判断）。

**异常中断保护**：`agent_loop` 的 try/finally 块中调用 finalize，确保异常退出也能触发最终更新。

### 3. PlanProgressTracker 生命周期

**创建时机**：在 `Engine.chat()` 中，进入 executing mode 的 agent_loop 调用前创建。

```python
# engine.py chat() 方法中
if mode == "executing" and plan_yaml_exists:
    fast_profile = self._config.fast_profile()  # 新方法
    plan_tracker = PlanProgressTracker(
        plan_yaml_path=session_sandbox / "PLAN.yaml",
        profile=fast_profile,
        event_handler=self._event_handler,
        session_id=session_id,
    )
else:
    plan_tracker = None

# 传入 agent_loop
await agent_loop(..., plan_tracker=plan_tracker)
```

### 4. Fast Model 配置

**新增环境变量**：

| 变量名 | 说明 | 默认值 |
|--------|------|--------|
| `FAST_MODEL` | 用于轻量级任务的模型 ID | 无（fallback 到 `MODEL_ID`） |
| `FAST_BASE_URL` | Fast model API 地址 | fallback 到 `BASE_URL` |
| `FAST_API_KEY` | Fast model API key | fallback 到 `API_KEY` |

**EngineConfig 扩展**：

```python
class EngineConfig(BaseSettings):
    # 现有字段...
    fast_model: str = ""       # FAST_MODEL
    fast_base_url: str = ""    # FAST_BASE_URL
    fast_api_key: str = ""     # FAST_API_KEY

    def fast_profile(self) -> LLMProfile:
        """返回 fast model profile，未配置时 fallback 到主 profile"""
        if not self.fast_model:
            return self.create_profile()
        return LLMProfile(
            model=self.fast_model,
            api_base=self.fast_base_url or self.base_url,
            api_key=self.fast_api_key or self.api_key,
            enable_thinking=False,  # fast 调用不需要 thinking
            # 其它字段从主 profile 继承
        )
```

### 5. LLM 调用设计（Tool Calling 模式）

**核心思路**：使用 `chat_completion` 的 `tool_defs` 参数定义结构化工具，LLM 通过 tool call 返回数据，无需解析自由文本 JSON。

**定义工具 schema**：

```python
PLAN_STATUS_TOOL = ToolDef(
    name="update_plan_status",
    description="更新 plan 中 step 的执行状态",
    parameters={
        "type": "object",
        "properties": {
            "updates": {
                "type": "array",
                "description": "状态发生变化的 step 列表。没有变化时传空数组",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {
                            "type": "string",
                            "description": "step 的 id（如 '1', '1.1', '2.3'）"
                        },
                        "status": {
                            "type": "string",
                            "enum": ["pending", "running", "done", "failed"]
                        }
                    },
                    "required": ["id", "status"]
                }
            }
        },
        "required": ["updates"]
    }
)
```

**LLM 调用方式**：

```python
async def _call_llm(self, plan_content, tool_name, tool_input, tool_result):
    messages = [
        {"role": "system", "content": PLAN_TRACKER_SYSTEM_PROMPT},
        {"role": "user", "content": f"当前 Plan：\n{plan_content}\n\n"
                                     f"刚执行的工具：{tool_name}\n"
                                     f"工具参数：{json.dumps(tool_input, ensure_ascii=False)[:500]}\n"
                                     f"工具结果：{tool_result[:2000]}"},
    ]
    result = await chat_completion(
        profile=self._profile,
        messages=messages,
        tool_defs=[PLAN_STATUS_TOOL],  # 强制通过 tool call 返回
        session_id=self._session_id,
    )
    # result["tool_calls"][0]["function"]["arguments"] 就是结构化 JSON
    # 无需手动解析，直接 json.loads 即可
    return json.loads(result["tool_calls"][0]["function"]["arguments"])
```

**系统提示词**：

```
你是 plan 进度追踪器。根据工具执行结果，判断 plan 中哪些 step 的状态发生了变化。

状态定义：
- pending: 尚未开始
- running: 正在进行中（有相关操作但未完成）
- done: 已完成
- failed: 执行失败

判断规则：
- 只报告状态发生变化的 step，无变化则传空数组
- 一个 step 的所有子 step 都 done 时，父 step 也应标记为 done
- 如果工具执行失败且与某个 step 直接相关，标记该 step 为 failed
- running 表示有相关操作在进行但尚未完成（如文件创建了一半、API 只实现了部分端点）

调用 update_plan_status 工具返回你的判断。
```

**finalize 用户消息**（对话结束时）：
```
当前 Plan：
{plan_yaml_content}

智能体已完成本轮对话。请根据当前状态做最终判断：
- running 状态的 step 如果实际已完成，更新为 done
- 如果所有子 step 已完成，父 step 也应标记为 done
调用 update_plan_status 工具返回。
```

### 5.1 ID 自动生成

**函数**：`assign_step_ids(steps: list[dict]) -> list[dict]`

在 PLAN.yaml 写入磁盘前（`validate_plan_yaml` 通过后），DFS 遍历自动编号：

```python
def assign_step_ids(steps: list[dict], prefix: str = "") -> list[dict]:
    """确定性地为每个 step 分配层级编号 id"""
    for i, step in enumerate(steps, 1):
        step["id"] = f"{prefix}{i}" if not prefix else f"{prefix}.{i}"
        if step.get("children"):
            assign_step_ids(step["children"], step["id"])
    return steps
```

- 输入：`[{label: "A", children: [{label: "A1"}, {label: "A2"}]}, {label: "B"}]`
- 输出 id：`"1"`, `"1.1"`, `"1.2"`, `"2"`
- **幂等**：多次调用结果相同，不依赖旧 id 值
- **调用位置**：`executor/tools.py` 中 Write PLAN.yaml 的处理逻辑，在 `validate_plan_yaml()` 之后、写入文件之前

### 6. 事件设计

**新增事件**：`plan:status:update`

```python
# payload
{
    "statuses": {
        "step-1": "done",
        "step-1-1": "running",
        "step-2": "pending"
    },
    "plan_yaml": "..."  # 完整的更新后 PLAN.yaml 内容（前端用于重建 plan 树）
}
```

**为什么 payload 包含完整 PLAN.yaml**：前端 `parsePlanTree()` 已有从 YAML 文本构建 PlanNode 树的逻辑，直接复用比传增量 diff 更简单可靠。

## 需要修改的文件清单

### 后端（core）

| 文件 | 修改内容 |
|------|---------|
| `core/src/blade_agent/core/executor/plan_progress.py` | **新建** — PlanProgressTracker 类（含 Lock 并发控制、原子写、异常降级） |
| `core/src/blade_agent/core/executor/agent_loop.py` | 添加 plan_tracker 参数，PostToolUse 后触发更新，try/finally 中 finalize |
| `core/src/blade_agent/core/executor/tasks.py` | validate_plan_yaml 新增 `id` 和 `status` 字段验证（可选，值枚举），Write PLAN.yaml 时自动生成 id |
| `core/src/blade_agent/core/config.py` | EngineConfig 新增 fast_model/fast_base_url/fast_api_key 字段 + fast_profile() 方法 |
| `core/src/blade_agent/core/engine.py` | chat() 中创建 PlanProgressTracker 并传入 agent_loop |

### 前端（web）

| 文件 | 修改内容 |
|------|---------|
| `web/packages/core/src/components/plan/types.ts` | PlanNode 新增 `status` 字段 |
| `web/packages/core/src/components/plan/parse-plan-tree.ts` | 解析 YAML 中的 `status` 字段 |
| `web/packages/core/src/components/plan/phases/PlanTree.tsx` | 节点渲染添加状态指示器（图标/颜色） |
| `web/packages/core/src/api/socket.ts` | 新增 `plan:status:update` 事件处理器，更新 plan 数据 |
| `web/packages/core/src/stores/chat-store.ts` | 添加 `updatePlanStatus` action（或在现有 plan 数据流中处理） |

## 前端可视化设计

### PlanNode 状态指示器

| 状态 | 图标 | 颜色 | 效果 |
|------|------|------|------|
| `pending` | `Circle`（空心圆） | `muted-foreground` | 静态 |
| `running` | `Loader2`（旋转） | `primary` | `animate-spin` |
| `done` | `CheckCircle2` | `green-500` | 短暂 scale 动画后静态 |
| `failed` | `XCircle` | `destructive` | 静态 |

### 流式/历史一致性

- **流式**：`plan:status:update` 事件 → socket handler 调用 `parsePlanTree(event.plan_yaml)` → 更新 PlanData.plan
- **历史加载**：REST API 返回 session 消息 → `parsePlanMessages()` 提取最后一次 Write PLAN.yaml 的内容 → `parsePlanTree()` 解析（PLAN.yaml 自带 status 字段，自动还原）

两条路径最终都通过 `parsePlanTree()` 构建 PlanNode 树，status 字段来自 PLAN.yaml，天然一致。

## 测试策略

### 单元测试

1. `PlanProgressTracker.should_trigger()` — 优先工具每次返回 True，其它工具计数逻辑
2. `validate_plan_yaml()` — status 字段验证：合法值通过、非法值拒绝、缺失字段默认 pending
3. `assign_step_ids()` — 层级编号正确性、幂等性
4. `parsePlanTree()` — 含 status/id 字段的 YAML 正确解析到 PlanNode

### 提示词测试用例（LLM Agent Test）

以下测试用例使用与真实智能体一致的工具格式（tool_name、tool_input dict、tool_result JSON string），可作为 LLM eval 的 golden set。每个用例的输入严格对应 `_call_llm` 的 user message 模板。

#### 共用 Plan（所有用例基于同一个真实规模的 PLAN.yaml）

```yaml
title: 新员工入职环境开通
objective: 为 3 名后端工程师完成账号、权限与开发环境准备
steps:
  - id: "1"
    label: IT 环境开通
    skill: lark-cli/IT环境开通
    status: pending
    children:
      - id: "1.1"
        label: 账号开通
        skill: lark-cli/账号开通
        status: pending
        children:
          - id: "1.1.1"
            label: 收集员工信息
            status: pending
          - id: "1.1.2"
            label: 创建统一认证账号
            status: pending
      - id: "1.2"
        label: 权限配置
        skill: lark-cli/权限管理
        status: pending
  - id: "2"
    label: 配置开发环境
    skill: lark-cli/开发环境配置
    status: pending
    children:
      - id: "2.1"
        label: 安装开发工具链
        status: pending
      - id: "2.2"
        label: 配置代码仓库访问
        status: pending
  - id: "3"
    label: 通知相关人员
    status: pending
notes:
  - 下周一前完成全部准备
  - 通知各部门管理员
```

---

#### 用例 1：子智能体启动，开始执行第一个 skill 分支

**tool_name**: `Agent`

**tool_input**:
```json
{
  "description": "IT 环境开通",
  "prompt": "为以下 3 名新员工完成 IT 环境开通：\n- 张三 (zhangsan@company.com)\n- 李四 (lisi@company.com)\n- 王五 (wangwu@company.com)\n\n请先执行 [[账号开通]] 子技能，然后执行 [[权限管理]] 子技能。",
  "skill_id": "lark-cli/IT环境开通"
}
```

**tool_result**:
```
已完成 IT 环境开通：

1. 账号开通（3/3 完成）
   - 张三: uid_001, zhangsan@company.com
   - 李四: uid_002, lisi@company.com
   - 王五: uid_003, wangwu@company.com

2. 权限配置（3/3 完成）
   - 已为 3 名员工配置 repo_access, merge_pr, ci_trigger 权限
   - LDAP 组 engineering-backend 已更新
```

**期望 tool call**:
```json
{"updates": [
  {"id": "1", "status": "done"},
  {"id": "1.1", "status": "done"},
  {"id": "1.1.1", "status": "done"},
  {"id": "1.1.2", "status": "done"},
  {"id": "1.2", "status": "done"}
]}
```

**判断依据**：Agent 返回的 FinishTask 总结明确表示账号开通和权限配置都已完成，整个 "1" 分支全部 done。

---

#### 用例 2：RunSkillTool 部分完成（skill 进度 2/4）

先更新 plan 状态为用例 1 之后：1 分支全部 done，2 分支刚开始。

**当前 Plan 状态**（1 分支已 done，省略重复部分，只展示变化）：
```yaml
# ... 同上，但 1 及其子节点全部 status: done
# 2 分支：
  - id: "2"
    label: 配置开发环境
    skill: lark-cli/开发环境配置
    status: running
    children:
      - id: "2.1"
        label: 安装开发工具链
        status: running
      - id: "2.2"
        label: 配置代码仓库访问
        status: pending
```

**tool_name**: `RunSkillTool`

**tool_input**:
```json
{
  "skill_id": "lark-cli/开发环境配置",
  "tool_name": "InstallToolchain",
  "args": {
    "user_ids": ["uid_001", "uid_002", "uid_003"],
    "tools": ["python3.12", "nodejs20", "docker"]
  }
}
```

**tool_result**:
```json
{"skill_id": "lark-cli/开发环境配置", "tool_name": "InstallToolchain", "result": {"installed": {"uid_001": ["python3.12", "nodejs20", "docker"], "uid_002": ["python3.12", "nodejs20", "docker"], "uid_003": ["python3.12", "nodejs20", "docker"]}, "status": "success"}, "progress": "lark-cli/开发环境配置: 2/4 成功。未调用: ConfigureIDE, SetupRepoAccess。请继续调用未调用的工具。"}
```

**期望 tool call**:
```json
{"updates": [
  {"id": "2.1", "status": "done"}
]}
```

**判断依据**：`InstallToolchain` 成功且与 "安装开发工具链" step 直接对应。但 progress 显示 2/4，skill 整体未完成，所以父节点 "2" 保持 running。"2.2 配置代码仓库访问" 对应的工具 `SetupRepoAccess` 尚未调用，保持 pending。

---

#### 用例 3：RunSkillTool 失败

**tool_name**: `RunSkillTool`

**tool_input**:
```json
{
  "skill_id": "lark-cli/开发环境配置",
  "tool_name": "SetupRepoAccess",
  "args": {
    "user_ids": ["uid_001", "uid_002", "uid_003"],
    "repos": ["backend-monorepo", "infra-config"]
  }
}
```

**tool_result**:
```json
{"skill_id": "lark-cli/开发环境配置", "tool_name": "SetupRepoAccess", "result": {"error": "Permission denied: bot user lacks admin access to backend-monorepo"}, "progress": "lark-cli/开发环境配置: 2/4 成功。1 失败。失败详情: SetupRepoAccess: Permission denied: bot user lacks admin access to backend-monorepo。不要重试已失败的工具，直接调用 FinishTask 汇报结果。"}
```

**期望 tool call**:
```json
{"updates": [
  {"id": "2.2", "status": "failed"}
]}
```

**判断依据**：`SetupRepoAccess` 与 "配置代码仓库访问" 直接对应，工具失败标记为 failed。注意父节点 "2" 不应标记为 failed——子节点部分失败时父节点保持 running，等待 finalize 时再做最终判断。

---

#### 用例 4：Write 工具写入与 plan 相关的文件

**当前 Plan 状态**：所有 step 仍为 pending（对话刚开始执行）。

**tool_name**: `Write`

**tool_input**:
```json
{
  "file_path": "onboarding/employee_list.csv",
  "content": "name,email,department\n张三,zhangsan@company.com,backend\n李四,lisi@company.com,backend\n王五,wangwu@company.com,backend\n"
}
```

**tool_result**:
```
已写入 156 字符到 /Users/user/workspace/onboarding/employee_list.csv
```

**期望 tool call**:
```json
{"updates": [
  {"id": "1.1.1", "status": "done"}
]}
```

**判断依据**：写入了员工信息 CSV，与 "收集员工信息" step 直接对应。这是一个完整的文件写入（包含所有 3 名员工），可以判定为 done 而非 running。同时 "1.1" 从 pending 变为 running（子节点有动作了），但因为 "1.1.2" 还是 pending，所以 "1.1" 可以标记 running 也可以不报（LLM 的合理判断范围）。

**可接受的替代输出**（宽松）：
```json
{"updates": [
  {"id": "1.1.1", "status": "done"},
  {"id": "1.1", "status": "running"},
  {"id": "1", "status": "running"}
]}
```

---

#### 用例 5：累计 3 次 Read/Bash 后触发，但无实质进度变化

**tool_name**: `Bash`

**tool_input**:
```json
{
  "command": "cat /etc/os-release",
  "description": "检查操作系统版本"
}
```

**tool_result**:
```
NAME="Ubuntu"
VERSION="22.04.3 LTS (Jammy Jellyfish)"
ID=ubuntu
```

**期望 tool call**:
```json
{"updates": []}
```

**判断依据**：这是一个诊断性操作，不对应任何具体 plan step 的推进。LLM 应该识别出这与 plan 无关并返回空更新。

---

#### 用例 6：Agent 返回因 max_turns 耗尽的 fallback 摘要

**tool_name**: `Agent`

**tool_input**:
```json
{
  "description": "配置开发环境",
  "prompt": "为 uid_001, uid_002, uid_003 配置开发环境。\n\n请执行 [[开发环境配置]] 技能。",
  "skill_id": "lark-cli/开发环境配置"
}
```

**tool_result**:
```
[fork-开发环境配置-a1b2c3] max_turns (100) exhausted. Tool calls completed:

1. `RunSkillTool({"skill_id":"lark-cli/开发环境配置","tool_name":"InstallToolchain"})`
   Result: {"installed": {"uid_001": [...], "uid_002": [...], "uid_003": [...]}, "status": "success"}

2. `RunSkillTool({"skill_id":"lark-cli/开发环境配置","tool_name":"ConfigureIDE"})`
   Result: {"configured": 3, "status": "success"}

3. `RunSkillTool({"skill_id":"lark-cli/开发环境配置","tool_name":"SetupRepoAccess"})`
   Result: {"error": "Permission denied: bot user lacks admin access to backend-monorepo"}
```

**期望 tool call**:
```json
{"updates": [
  {"id": "2.1", "status": "done"},
  {"id": "2.2", "status": "failed"}
]}
```

**判断依据**：子智能体因 max_turns 耗尽而退出，但从工具调用记录可以看出：InstallToolchain + ConfigureIDE 成功（对应 2.1 安装开发工具链），SetupRepoAccess 失败（对应 2.2 配置代码仓库访问）。父节点 "2" 不标记为 done 或 failed（混合状态）。

---

#### 用例 7：finalize — 对话结束时的最终状态总结

**当前 Plan 状态**（经过前面所有操作后）：
```yaml
title: 新员工入职环境开通
objective: 为 3 名后端工程师完成账号、权限与开发环境准备
steps:
  - id: "1"
    label: IT 环境开通
    skill: lark-cli/IT环境开通
    status: done
    children:
      - id: "1.1"
        label: 账号开通
        skill: lark-cli/账号开通
        status: done
        children:
          - id: "1.1.1"
            label: 收集员工信息
            status: done
          - id: "1.1.2"
            label: 创建统一认证账号
            status: done
      - id: "1.2"
        label: 权限配置
        skill: lark-cli/权限管理
        status: done
  - id: "2"
    label: 配置开发环境
    skill: lark-cli/开发环境配置
    status: running
    children:
      - id: "2.1"
        label: 安装开发工具链
        status: done
      - id: "2.2"
        label: 配置代码仓库访问
        status: failed
  - id: "3"
    label: 通知相关人员
    status: running
```

**finalize prompt**（无具体工具上下文，使用 finalize 专用模板）

**期望 tool call**:
```json
{"updates": [
  {"id": "2", "status": "failed"},
  {"id": "3", "status": "done"}
]}
```

**判断依据**：
- "2" 的子节点有 failed（2.2），在 finalize 时应判定为 failed（部分失败 = 整体失败）
- "3 通知相关人员" 是 running 状态，智能体已退出说明操作已完成，应标记 done
- "1" 分支已全部 done，无需更新

### 集成测试

1. 完整流程：tool 执行 → tracker 触发 → LLM tool call 返回 → PLAN.yaml 更新 → 事件发出
2. finalize 流程：对话结束 → 最终状态更新
3. 并发安全：多个 schedule_update 快速触发，验证 Lock 串行化和 PLAN.yaml 一致性

## Codex Review 修复项

基于 Codex 审查（review.md）整合的修复：

| 问题 | 解决方案 |
|------|---------|
| Step ID 不稳定（前端每次重建临时 ID） | PLAN.yaml 引入稳定 `id` 字段（层级编号），由代码 DFS 遍历确定性生成（`assign_step_ids`），不依赖 LLM |
| 并发读改写竞态 | PlanProgressTracker 内部 `asyncio.Lock` 串行化，`schedule_update` + `_pending_task` 追踪 |
| 子代理 fork 内工具执行不触发 tracker | Agent 工具已在 PRIORITY_TOOLS 中，fork 返回结果时主循环触发更新，覆盖子代理的整体产出 |
| I/O 异常静默失效 | 全程 try/except + logger.warning，tracker 失败不影响主流程 |
| finalize 异常中断跳过 | agent_loop 的 try/finally 中调用 finalize |
| YAML 重写丢失注释/格式 | 使用 ruamel.yaml round-trip 模式保留原始格式 |

## 安全考虑

- LLM 通过 tool calling 返回结构化数据，`json.loads` 解析 tool call arguments 后仍需校验 step id 是否存在于当前 plan 中，忽略未知 id
- tool_result 截断到 2000 字符传给 LLM，避免泄露过多 context
- PLAN.yaml 写入使用原子写（先写临时文件再 rename），避免并发损坏
- Lock 保证同一时刻只有一个更新在读改写 PLAN.yaml

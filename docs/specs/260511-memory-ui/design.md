# 技术设计文档

## 1. 架构概览

```mermaid
flowchart LR
    A[用户点击 GlobalHeader/我的记忆] --> B[/memories 路由]
    B --> C[MemoriesPage]
    C -->|TanStack Query| D[memoriesApi.listMemories]
    C -->|点击 新增| E[MemoryCreateDialog]
    E -->|memoriesApi.createMemory| F[POST /api/memories]
    F --> G[MemoryStore.add user_id, source_session=manual]
    G --> H[(SQLite memories)]
```

主线：现有 `MemoriesPage` + 新增 `MemoryCreateDialog`；后端新增一个 `POST /api/memories` 路由，复用现有 `MemoryStore.add()`。HeaderActions 加一项跳转。

## 2. 技术栈与选型

- 后端：FastAPI + Pydantic v2 + 现有 `MemoryStore`（无新依赖）。
- 前端：React 19 + TanStack Query + wouter + Tailwind（无新依赖）。
- 弹窗：复刻现有 `HeaderActions.tsx` 中"设置"模态的样式（固定层级 + `bg-black/40` 遮罩 + `rounded-2xl border` 容器），保持视觉一致。

## 3. 后端设计

### 3.1 新增路由

文件：`server/src/blade_agent/server/routes/memories.py`

```python
class MemoryCreateBody(BaseModel):
    content: str = Field(..., min_length=1, max_length=500)
    type: Literal["feedback", "experience"] = "feedback"
    skill_name: str | None = Field(None, max_length=255)


@router.post("", response_model=MemoryResponse, status_code=201)
def create_memory(
    body: MemoryCreateBody,
    user_id: str = Depends(get_current_user_id),
):
    store = _get_memory_store()
    new_id = store.add(
        type=body.type,
        content=body.content,
        source_session="manual",
        user_id=user_id,
        skill_name=body.skill_name,
    )
    mem = store.get(new_id, user_id=user_id)
    if mem is None:
        raise HTTPException(500, "Memory created but not retrievable")
    return _to_response(mem)
```

要点：
- `source_session = "manual"`：硬编码哨兵值，与自动写入区分但不影响排序/淘汰。
- `MemoryStore.add()` 已存在（store.py:81），直接复用，无需新增底层方法。
- 状态码 `201 Created` 表达资源新建语义。
- 字段约束与 `MemoryUpdateBody` 对齐（`content` 1–500，`skill_name` ≤255）。

### 3.2 权限

所有路由复用现有 `Depends(get_current_user_id)`。用户只能创建自己名下的记忆，无法伪造 `user_id`。

### 3.3 错误处理

- `content` 校验失败 → FastAPI 自动返回 422（Pydantic）。
- 未登录 → 401（现有依赖行为）。
- `MemoryStore` 落库失败抛 `sqlite3.Error` → 框架转 500。

## 4. 前端设计

### 4.1 API 客户端

文件：`web/packages/core/src/api/memories.ts`

新增导出：

```ts
export interface MemoryCreateBody {
  content: string
  type?: "feedback" | "experience"
  skill_name?: string | null
}

export async function createMemory(body: MemoryCreateBody): Promise<Memory> {
  return apiFetch("/api/memories", {
    method: "POST",
    body: JSON.stringify(body),
  })
}
```

### 4.2 MemoryCreateDialog 组件

位置：`web/apps/web/src/pages/MemoriesPage.tsx` 内或同目录拆分文件 `components/MemoryCreateDialog.tsx`。为避免单文件膨胀，**拆分为独立组件**。

接口：

```ts
interface MemoryCreateDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void  // 触发列表 invalidate
}
```

内部状态（`useState`，不引入 Zustand）：
- `content: string`、`type: "feedback" | "experience"`、`skillName: string`
- `mutation = useMutation({ mutationFn: memoriesApi.createMemory, ... })`

校验：与现有编辑表单一致——`content.trim()` 非空、长度 ≤500。

弹窗样式：复制 `HeaderActions.tsx` 中 settings 模态的容器/遮罩 className，把宽度调整到适合表单（约 `max-w-md`）。

**避免 useEffect 滥用**：表单字段在 `open` 由 false→true 时重置，使用 `useEffectEvent` 或直接挂在打开按钮的 onClick 中重置（推荐后者，因为 dialog 由父组件 open prop 控制）。

### 4.3 MemoriesPage 改动

文件：`web/apps/web/src/pages/MemoriesPage.tsx`

1. 头部加一个 "新增记忆" 按钮（位于"共 N 条"右侧、用 `ml-auto` 推到右边）。
2. `const [createOpen, setCreateOpen] = useState(false)`。
3. 在页面末尾渲染 `<MemoryCreateDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={invalidate} />`。

按钮文案："新增记忆"，使用 lucide-react `Plus` 图标。

### 4.4 GlobalHeader 入口

文件：`web/apps/web/src/components/layout/HeaderActions.tsx`

1. `import { useLocation } from "wouter"` 并取 `const [, navigate] = useLocation()`。
2. 引入 `BookMarked` 或 `Brain` 图标（lucide-react）。
3. 在"设置"按钮和"切换主题"按钮之间新增菜单项：

```tsx
<button
  type="button"
  onClick={() => {
    setMenuOpen(false)
    navigate("/memories")
  }}
  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
  role="menuitem"
>
  <BookMarked size={13} />
  我的记忆
</button>
```

## 5. 数据库与 API

- 表结构不变（沿用 `memories`）。
- `source_session` 字段保留 `NOT NULL`，新增记忆写入 `"manual"`。
- 评分 / 淘汰 / 注入流程完全复用，零回归风险。

## 6. 测试策略

### 6.1 后端单元测试

文件：`tests/test_server_memories.py`（已存在，追加用例）

- `test_create_memory_success`：登录用户 POST 合法 body → 201 + 返回 `MemoryResponse`，断言 `source_session == "manual"`、`user_id == 当前用户`。
- `test_create_memory_validates_content_length`：content 超 500 → 422。
- `test_create_memory_requires_login`：未登录 → 401。
- `test_create_memory_then_appears_in_list`：创建后调用 `GET /api/memories` 能看到该条。
- `test_created_memory_is_injectable`：调用 `MemoryStore.list_for_injection(user_id, skill_name=None)` 能命中（验证与自动记忆行为一致）。

### 6.2 前端

不引入 e2e，依赖人工冒烟：
- 启动 web 后，从用户菜单进入 `/memories`，点击"新增记忆"填表保存，验证列表出现新条目。
- 验证表单校验：空内容、501 字。
- 验证：刷新页面后新条目仍在；用别的用户登录看不到。

### 6.3 现有测试不受影响

- 自动抽取流程（`should_extract` / `extract_memories` / `finalize_pending_memory_extraction`）零改动，相关测试不动。

## 7. 安全考虑

- `user_id` 强制由依赖注入，前端 body 无法传入，避免越权。
- `content` 长度上限 500 限制 prompt 注入膨胀风险，沿用现有约束。
- 不允许用户设置 `disabled / hit_count / created_at` 等系统字段，仅暴露 `content / type / skill_name`。
- `source_session = "manual"` 在日志和 API 返回中可见，便于审计区分。

## 8. 风险与回退

- 风险：用户大量手动创建低质量记忆 → 现有淘汰机制（>100 条按评分淘汰）会自然处理；UI 上 500 字长度约束兜底。
- 回退：移除 `POST` 路由 + 隐藏"新增记忆"按钮即可，数据保持兼容（`source_session="manual"` 的记录不会破坏其他流程）。

## 9. 单文件行数检查

- `server/routes/memories.py` 当前约 205 行，新增约 25 行 → 230 行，远低于 1500 限制。
- `MemoriesPage.tsx` 当前约 465 行；新增对话框**拆分到独立文件**，主文件预计 +15 行（按钮 + state + 渲染），仍安全。
- 新增 `MemoryCreateDialog.tsx` 预计 ~120 行。

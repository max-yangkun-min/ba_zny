# 技术设计

## 架构概览

两层防御策略：后端自动修正 + 前端容错解析，确保 AskUserQuestion 在 LLM 输出格式异常时仍能正确渲染。

## 修改文件清单

| 文件 | 修改内容 |
|------|---------|
| `core/src/blade_agent/core/executor/tools.py` | `ask_user_impl` 增加类型校验和自动修正 |
| `web/packages/core/src/components/chat/AskUserQuestionBlock.tsx` | `parseAskUserQuestion` 增加双重解析 |
| `web/packages/core/src/components/plan/parse-plan-messages.ts` | Plan 模式的 AskUserQuestion 解析增加同样容错 |

## 详细设计

### 1. 后端 `ask_user_impl`（tools.py:675-679）

**当前实现：**
```python
async def ask_user_impl(args: dict, _history: list) -> str:
    if not args.get("questions"):
        return json.dumps({"error": "questions 参数必填"}, ensure_ascii=False)
    return json.dumps(args, ensure_ascii=False)
```

**修改后：**
```python
async def ask_user_impl(args: dict, _history: list) -> str:
    questions = args.get("questions")
    if not questions:
        return json.dumps({"error": "questions 参数必填"}, ensure_ascii=False)
    # LLM 偶尔将 questions 输出为 JSON 字符串而非数组，自动修正
    if isinstance(questions, str):
        try:
            questions = json.loads(questions)
        except (json.JSONDecodeError, TypeError):
            return json.dumps({"error": "questions 必须是数组"}, ensure_ascii=False)
    if not isinstance(questions, list):
        return json.dumps({"error": "questions 必须是数组"}, ensure_ascii=False)
    args["questions"] = questions
    return json.dumps(args, ensure_ascii=False)
```

### 2. 前端 `parseAskUserQuestion`（AskUserQuestionBlock.tsx:228-239）

**修改后：**
```typescript
export function parseAskUserQuestion(
  toolResult: string | null | undefined,
): AskUserQuestionData | null {
  if (!toolResult) return null
  try {
    const parsed = JSON.parse(toolResult)
    let questions = parsed?.questions
    // 容错：LLM 偶尔将 questions 输出为 JSON 字符串
    if (typeof questions === "string") {
      try {
        questions = JSON.parse(questions)
      } catch {
        return null
      }
    }
    if (Array.isArray(questions)) return { questions } as AskUserQuestionData
  } catch {
    // not JSON
  }
  return null
}
```

### 3. Plan 模式解析（parse-plan-messages.ts:78-85）

复用 `parseAskUserQuestion` 函数，替换当前的内联解析逻辑，避免 Plan 和 Chat 两条路径行为不一致（Codex Review 发现的问题）。

## 测试策略

- 后端：单元测试覆盖三种输入场景（正常数组、JSON 字符串、非法值）
- 前端：无需新增测试，修改为容错逻辑，不影响正常路径

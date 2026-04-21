# 技术设计（v1 · 历史版本）

> **⚠️ 已被 design-v2.md 取代**
>
> v1 把"session 下 skill 数量"当作门控信号（长度 = 1 才进三栏，否则显示信息性 banner）。
> v2 把"主 skill"建模成 `SessionInfo.primary_skill_id` + 创建时的配置快照，页面骨架只
> 读快照，不再依赖 `/api/sessions/:id/skills` 的返回长度。v2 允许一个 session 有多个
> 可用 skill。
>
> 请参考 `design-v2.md`。本文档保留以便追溯 v1 的实现决策；tasks.md 仍驱动剩余工作。

## 0. 范围与前提

- 当前阶段 `/ship-attack` 页面**仅服务于 `agent_env/skills/` 下的本地 skill**；**同一个 session 只运行一个 skill**
- "专用单-skill session" 是 ship-attack 页面的**唯一支持场景**（本期范围限制，非系统异常）
- 判定主 skill：调 `GET /api/sessions/{session_id}/skills`（该接口实现上是列出 session 目录下的所有 skill，并非"主 skill 查询"专用接口）
  - 返回列表长度 = 1 → 取该条作为主 skill
  - 长度 = 0 或 > 1 → 页面进入"本期预期拒绝"状态（**不是系统错误**），显示友好提示而非报错
- 辅助 skill、依赖 skill、template 预加载多 skill 的 session 属于本期预期拒绝。若后续版本需支持，需引入"主 skill 标记"机制（例如 `SessionInfo.primary_skill_id`），不在本次范围
- SKILL.md frontmatter 的 `stages[].steps[]` 是 canonical step manifest 的**唯一来源**；每个步骤含 `n`（编号）和 `label`（标题）
- 不引入 arktype；前端类型定义沿用现有 TS interface（`web/packages/core/src/schemas/skill.ts` 现况）

## 1. 架构概览

```
SKILL.md frontmatter
   ├── stages[]            ──►  SkillRegistry.scan()  ──►  SkillDetail.stages (含 steps[n, label])
   └── parallel_modes[]    ──►  SkillRegistry.scan()  ──►  SkillDetail.parallel_modes
                                         │
                                         ▼
                             GET /api/skills/{skill_id}
                                         │
                                         ▼
                              useSessionSkillMeta()    (新 hook：/api/sessions/:id/skills → 长度校验 → /api/skills/:id)
                                         │
                      ┌──────────┬───────┴──────────┬──────────────────────┐
                      ▼          ▼                  ▼                      ▼
               StageStepBar  ParallelLaunch   whatif 发送侧         卡片可见性判定

运行时 Step 合成：
   TaskStore + useOutputFiles + SkillDetail.stages
       └──►  useStepManifestView()  ──►  StepInfo[] (全量 N 条，未开始的用 frontmatter.label)

三栏联动（点击阶段/步骤徽章）：
   selectStep(index)
        ├──► 左栏：复用 useMessageStepMap() 的 stepRanges → entry_id → scrollIntoView
        ├──► 中栏：scrollToStep 信号 + data-step 属性滚动
        └──► 右栏：直接切换 detail pane（现有逻辑读 selectedStepIndex）

全屏 + 草稿共享（R3.8）：
   ShipAttackShell 里两个视图并存 DOM，CSS display 切换
   ChatInput 加 externalDraft/externalAttachments prop（可选）
   两个 ChatInput 实例都读同一个 useChatDraftStore（ship-attack 专属，session-scoped）

引用 + What-if：
   QuoteButton ──► useQuoteDraftStore ──► QuoteChipList 挂在 ChatInput.slotAboveTextarea
        │
        ▼ 发送时
   useShipAttackSend 读 drafts → 算 from_step → 用 useMessageStepMap 拿 step≥N 的 entry_ids
        │
        ▼
   socket.send({ whatif: { from_step, quotes, deprecate_entry_ids } })
        │
        ▼ server
   WhatIfRerunService.start():
        ├── 重置 task[from_step..END] = pending
        ├── history_store.mark_deprecated(deprecate_entry_ids)   (id 列表由前端给定)
        ├── rename session_workspace/step{N}_*/ → step{N}_*.deprecated_{ts}/
        ├── compose_prompt(防回退提示 + 引用 + 用户文本)
        └── orchestrator.chat(ChatRequest)

附件预览（R6）：
   UserMessageBubble 的 <img> 块 ──► onClick 打开 MediaLightbox (gif/webp/apng 浏览器原生播放)
   MessageFileAttachmentList / TextAttachmentPills 的 pill ──► onClick 按扩展名分派 → Lightbox / FilePreviewDialog
```

## 2. 数据模型

### 2.1 SKILL.md frontmatter 扩展

```yaml
stages:
  - id: planning
    name: 前置规划
    steps:
      - { n: 1, label: 态势分析 }
      - { n: 2, label: 威胁识别 }
      - { n: 3, label: 航渡部署 }
      - { n: 4, label: 兵力部署 }
  - id: execution
    name: 打击执行
    steps:
      - { n: 5, label: 武器配置 }
      - ...

parallel_modes:
  - id: defense
    name: 防御优先
    prompt_hint: ...
  - ...
```

- `stages[].steps` 每条是 `{ n: int, label: str }`，二者都必填
- 未运行的步骤在 UI 中使用 `label` 作为标题

### 2.2 后端 SkillMeta 扩展

`host/src/blade_agent/host/skills/registry.py`：

```python
@dataclass(slots=True, frozen=True)
class StepSpec:
    n: int
    label: str

@dataclass(slots=True, frozen=True)
class StageSpec:
    id: str
    name: str
    steps: tuple[StepSpec, ...]

@dataclass(slots=True, frozen=True)
class ParallelMode:
    id: str
    name: str
    prompt_hint: str

@dataclass(slots=True)
class SkillMeta:
    # 既有字段省略...
    stages: tuple[StageSpec, ...] = ()
    parallel_modes: tuple[ParallelMode, ...] = ()
```

### 2.3 前端 TS interface 扩展

`web/packages/core/src/schemas/skill.ts`（保持 TS interface，不引入 arktype）：

```typescript
export interface StepSpec {
  n: number
  label: string
}

export interface StageSpec {
  id: string
  name: string
  steps: StepSpec[]
}

export interface ParallelMode {
  id: string
  name: string
  prompt_hint: string
}

export interface SkillDetail {
  // 既有字段省略...
  stages?: StageSpec[]
  parallel_modes?: ParallelMode[]
}
```

### 2.4 引用草稿 QuoteRef

session-scoped Zustand store：

```typescript
type QuoteRef = {
  id: string                      // 唯一 id
  step_number: number             // 所属步骤
  card_title: string              // "步骤3 · 航渡部署"
  section: "whole_card" | "key_outputs"
  section_label: string           // "卡片" / "关键输出"
  content_snapshot: string        // 来自结构化数据源
}
```

**content_snapshot 来源**（不从 DOM）：
- `whole_card`：取该 step 的 `summary.md` 文本（前端 `queryClient.getQueryData(["step-summary", sessionId, stepNumber])` 或重新 `apiFetchText()`）
- `key_outputs`：取 `useOutputFiles()` 映射里该 step 的 `files[]`，渲染成字符串列表

## 3. 后端改动

### 3.1 SkillRegistry 解析新字段

`_parse_frontmatter`（`registry.py:111-128`）当前把所有 value `str(value)` 扁平化，**改造**：返回 `dict[str, Any]`，保留 dict/list 原貌；`sandbox` 特殊分支保留；既有字符串字段调用方用 `str()` 适配。

新增解析函数：

```python
def _extract_stages(frontmatter: dict) -> tuple[StageSpec, ...]:
    raw = frontmatter.get("stages")
    if not isinstance(raw, list): return ()
    stages = []
    for s in raw:
        if not (isinstance(s, dict) and "id" in s and "name" in s): continue
        steps_raw = s.get("steps")
        if not isinstance(steps_raw, list): continue
        steps = []
        for item in steps_raw:
            if not isinstance(item, dict): continue
            try:
                n = int(item["n"])
                label = str(item["label"])
            except (KeyError, TypeError, ValueError):
                continue
            steps.append(StepSpec(n=n, label=label))
        stages.append(StageSpec(
            id=str(s["id"]),
            name=str(s["name"]),
            steps=tuple(steps),
        ))
    return tuple(stages)

def _extract_parallel_modes(frontmatter: dict) -> tuple[ParallelMode, ...]:
    # 类似，校验 id/name/prompt_hint 三字段
```

**stages.steps sanity check**：在 `_scan()` 拼完 `SkillMeta` 后，若 `meta.stages` 非空，扫 skill 目录的 `scripts/step*_*.py` 拿真实编号集合；frontmatter 里声明的 `n` 不在此集合就 `logger.warning`，不 raise。

### 3.2 `GET /api/skills/{skill_id}` 返回字段

`server/routes/skills.py` 的 `get_skill()` 返回体增加 `stages`、`parallel_modes`。序列化：tuple-of-dataclass → list-of-dict（含嵌套的 StepSpec → `{n, label}`）。

### 3.3 WhatIf 重跑服务

新增 `host/src/blade_agent/host/orchestrator/whatif_rerun.py`：

```python
class WhatIfRerunService:
    def __init__(
        self,
        orchestrator: ChatOrchestrator,
        task_store,
        history_store: HistoryStore,
        workspace_root: Path,
    ):
        ...

    async def start(
        self,
        *,
        session_id: str,
        from_step: int,
        quotes: list[dict],            # 前端序列化的 QuoteRef
        user_text: str,
        deprecate_entry_ids: list[str],  # 前端提供，免后端推导
    ) -> ChatResult:
        # 1. 重置 task 状态
        self._reset_tasks(session_id, from_step)
        # 2. 历史消息逻辑作废（直接按前端给的 id 打标记，不做推导）
        self._history_store.mark_deprecated(
            session_id, deprecate_entry_ids, reason="whatif_rerun"
        )
        # 3. 产物目录改名
        self._rename_step_dirs_deprecated(session_id, from_step)
        # 4. 组装 prompt（含防回退提示）
        prompt = self._compose_whatif_prompt(from_step, quotes, user_text)
        # 5. 调用 orchestrator.chat()
        request = ChatRequest(session_id=session_id, message=prompt)
        return await self._orchestrator.chat(request)
```

**关键澄清**：
- **entry_id 推导交给前端**：不在后端重造 `useMessageStepMap` 的逻辑。前端已经有 stepRanges，随 whatif payload 把 `deprecate_entry_ids: string[]` 一并传给后端，后端只负责按 id 列表打标记
- **API 名字**：调用 `ChatOrchestrator.chat(ChatRequest)`（`orchestrator/chat.py:376`），不是原稿的 `run()`

各子方法：
- `_reset_tasks`：顶层前缀 ≥ from_step 的 task 置 `pending`；批量 emit `task_update`
- `_rename_step_dirs_deprecated`：`os.rename` `step{N}_xxx/` → `step{N}_xxx.deprecated_{unix_ts}/`（N ≥ from_step）。前端 `useOutputFiles()` 正则 `^step\d+$` 不匹配改名后的目录，天然从当前视图消失
- `_compose_whatif_prompt`：

  ```
  以下消息和 step 产物已标记为 deprecated_by_rerun，请基于最新用户假设从 step{from_step}
  开始完整重新推演，不要复用旧结论。

  [引用]
  [步骤{N} · {section_label}]
  {content_snapshot}
  ...

  {user_text}
  ```

### 3.4 HistoryStore 协议扩展

`core/src/blade_agent/core/protocols/history.py` 的 `HistoryStore` protocol 新增：

```python
def mark_deprecated(
    self, session_id: str, entry_ids: Sequence[str], reason: str
) -> None:
    """给 entry 打 deprecated 标记（不物理删除）。"""
```

`host/src/blade_agent/host/sessions/history.py` 的 `JsonlHistoryStore` 实现：在 jsonl 末尾 append 一条 `{"type": "mark_deprecated", "entry_ids": [...], "reason": "whatif_rerun"}` 的"事件条目"；读取时合并 events 得到作废 id 集合。**保持 append-only**，兼容现有 `branch_tip` 机制。

`ContextBuilder` / `build_llm_context`（`host/src/blade_agent/host/sessions/context.py:20`）在拼 prompt 时查作废集合，对匹配的 entry 文本前缀 `[已作废 · whatif 重跑]`。

### 3.5 多方案并行（复用现有 API）

复用 `sessionsApi.create(intent, template_id)`。前端循环调用，每个新 session 继承当前 session 的 `template_id`。

## 4. 前端改动

### 4.1 目录结构

```
web/apps/web/src/components/ship-attack/
├── stage-bar/
│   ├── StageStepBar.tsx
│   ├── StageStepBarCompact.tsx
│   ├── StepPill.tsx
│   └── use-stage-groups.ts
├── quote/
│   ├── QuoteButton.tsx
│   ├── QuoteChip.tsx
│   ├── QuoteChipList.tsx
│   └── quote-store.ts
├── parallel/
│   ├── ParallelLaunchButton.tsx
│   └── ParallelLaunchDialog.tsx
├── fullscreen/
│   └── FullscreenChatView.tsx
├── hooks/
│   ├── use-session-skill-meta.ts     ← 获取主 skill + 长度校验
│   ├── use-step-manifest-view.ts     ← manifest × runtime → 完整 StepInfo[]
│   ├── use-ship-attack-send.ts       ← 三栏/全屏共用发送逻辑
│   └── use-deprecate-entry-ids.ts    ← 从 stepRanges 提取 step≥N 的 entry_ids
└── chat-draft-store.ts               ← 全屏草稿共享（session-scoped）

修改文件：
├── ShipAttackShell.tsx               ← 加 fullscreen 状态，CSS 显隐，处理长度校验错误态
├── left/LeftPanel.tsx                ← 标题栏加按钮；ChatInput 传 slotAboveTextarea + externalDraft
├── center/CenterPanel.tsx            ← 顶部渲染 StageStepBar
├── center/StageCard.tsx              ← 卡片头 + 关键输出挂 QuoteButton
├── store.tsx                         ← 加 selectedStageId、rerunningSteps
└── left/HorizontalStepBar.tsx        ← 抽 StepPill 到共享

web/packages/core/src/
├── schemas/skill.ts                  ← 加 StepSpec/StageSpec/ParallelMode + SkillDetail 可选字段
├── api/sessions.ts                   ← 无改动（createSession 已支持 template_id）
├── api/skills.ts                     ← 无改动（listSessionSkills / getSkill 都已存在）
└── components/chat/
    ├── ChatInput.tsx                 ← 加 slotAboveTextarea + externalDraft/externalAttachments 可选 prop
    ├── UserMessageBubble.tsx         ← <img> 块包 <button> onClick 预览
    ├── MessageFileAttachmentList.tsx ← div → button，按扩展名分派预览
    ├── TextAttachmentPills.tsx       ← 同上
    └── (移动) ImageLightbox.tsx      ← 从 ship-attack/right/ 移到 chat/（或 shared/）
```

### 4.2 主 skill 获取 + 长度校验（R0）

**定性**：长度 0 或 > 1 属于"本期不支持此场景"（**预期拒绝**），文案按产品友好提示处理，不当系统错误。

```typescript
// use-session-skill-meta.ts
type UnsupportedReason =
  | { kind: "no_skill"; message: string }
  | { kind: "multiple_skills"; count: number; message: string }

export function useSessionSkillMeta() {
  const sessionId = useSessionStore((s) => s.activeSessionId)

  const skillsQuery = useQuery({
    queryKey: ["session-skills", sessionId],
    queryFn: () => sessionsApi.listSessionSkills(sessionId!),
    enabled: !!sessionId,
  })

  const skills = skillsQuery.data
  const primarySkillId = skills?.length === 1 ? skills[0].skill_id : null
  const unsupported: UnsupportedReason | null =
    skills == null ? null :
    skills.length === 0 ? {
      kind: "no_skill",
      message: "本 session 还没有绑定 skill。ship-attack 页面目前只支持绑定一个 skill 的 session。",
    } :
    skills.length > 1 ? {
      kind: "multiple_skills",
      count: skills.length,
      message: `本 session 绑定了 ${skills.length} 个 skill，ship-attack 页面目前仅支持专用单 skill session。如需此功能，请新建 session 并只绑定一个 skill。`,
    } :
    null

  const detailQuery = useQuery({
    queryKey: ["skill-detail", primarySkillId],
    queryFn: () => skillsApi.getSkill(primarySkillId!),
    enabled: !!primarySkillId,
  })

  return {
    skill: detailQuery.data,
    unsupported,
    isLoading: skillsQuery.isLoading || detailQuery.isLoading,
  }
}
```

`ShipAttackShell` 读 `unsupported`，非空时整页显示**信息性 banner**（友好提示 + 建议的下一步，不是红色错误样式），不进入三栏视图。

### 4.3 canonical step manifest 合成（R1.3）

```typescript
// use-step-manifest-view.ts
export function useStepManifestView(
  skillMeta: SkillDetail | undefined,
  tasks: Task[],
  outputFiles: StepFilesMap,
): StepInfo[] {
  return useMemo(() => {
    const manifestSteps: StepSpec[] | null = skillMeta?.stages
      ? skillMeta.stages.flatMap(s => s.steps).sort((a, b) => a.n - b.n)
      : null

    const runtimeSteps = deriveRuntimeSteps(tasks, outputFiles)

    if (!manifestSteps) return runtimeSteps

    return manifestSteps.map(({ n, label }) => {
      const existing = runtimeSteps.find(s => s.stepNumber === n)
      if (existing) {
        // 运行态有数据：优先用 runtime 的 title（来自 task goal / 输出目录名）
        // 只有 runtime title 空时才回退到 frontmatter label
        return { ...existing, stepTitle: existing.stepTitle || label }
      }
      // 未运行：用 frontmatter label
      return {
        stepNumber: n,
        stepTitle: label,
        status: "pending" as const,
        files: [],
      }
    })
  }, [skillMeta, tasks, outputFiles])
}
```

### 4.4 三栏联动

**左栏锚点复用 `useMessageStepMap`**：不新建定位 hook。

```typescript
// SteppedMessageView 订阅 scrollToStep:
useEffect(() => {
  if (scrollToStep == null) return
  const stepNumber = steps[scrollToStep]?.stepNumber
  const range = stepRanges.find(r => r.stepNumber === stepNumber)
  if (!range) return
  const msg = messages[range.startIndex]
  if (!msg) return
  const el = document.querySelector(`[data-entry-id="${msg.entry_id}"]`)  // 注意：entry_id 不是 id
  el?.scrollIntoView({ behavior: "smooth", block: "start" })
  clearScrollRequest()
}, [scrollToStep])
```

**右栏无需改造**：`selectedStepIndex` 变化时现有 `RightPanel` 自动切换 detail pane 内容。

### 4.5 全屏对话窗 + 草稿共享（R3.6-R3.8）

`ShipAttackShell` CSS 显隐：

```tsx
const [fullscreen, setFullscreen] = useState(false)
return (
  <>
    <div style={{ display: fullscreen ? "none" : "block", height: "100%" }}>
      <PanelGroup>...三栏...</PanelGroup>
    </div>
    <div style={{ display: fullscreen ? "block" : "none", height: "100%" }}>
      <FullscreenChatView onExit={() => setFullscreen(false)} />
    </div>
  </>
)
```

**草稿共享（R3.8）**：新增 `chat-draft-store.ts`。

**重要**：对齐当前 ChatInput 的真实数据模型，不另造新类型层。当前 ChatInput 内部用 `FileComposerAttachment`（见 `web/packages/core/src/components/chat/ChatInput.tsx:85` 附近），**上传状态已通过 `attachment.status` 字段内嵌**在 attachment 自身里，没有独立的"上传队列"概念。

```typescript
// ship-attack/chat-draft-store.ts
import type { FileComposerAttachment } from "@agent/core/chat"

type DraftState = {
  drafts: Record<string, string>                                // sessionId → 文本草稿
  attachments: Record<string, FileComposerAttachment[]>         // sessionId → 附件（含内嵌上传状态）
  setDraft: (sessionId: string, value: string) => void
  setAttachments: (sessionId: string, value: FileComposerAttachment[]) => void
  clearAll: (sessionId: string) => void
}
export const useChatDraftStore = create<DraftState>(...)
```

`ChatInput` 扩展可选 prop（只两个，不引入 `UploadTask`）：

```typescript
interface ChatInputProps {
  // 既有...
  slotAboveTextarea?: ReactNode
  externalDraft?: { value: string; setValue: (v: string) => void }
  externalAttachments?: {
    value: FileComposerAttachment[]
    setValue: (a: FileComposerAttachment[]) => void
  }
}
```

不传时，ChatInput 内部仍用 useState（向后兼容 Home/ChatDev）。传入时用 external 覆盖 internal。由于上传状态是 `FileComposerAttachment.status` 字段，共享同一数组即同时共享上传进度，无需再单独共享"上传队列"。

ship-attack 两个 ChatInput 实例（三栏 + 全屏）都传指向同一 store slice 的 external props，实现**同一份草稿/附件/上传状态**。

### 4.6 引用（R4）

只两处挂按钮（卡片头 + 关键输出块），`QuoteButton`：

```typescript
// QuoteButton.tsx
export function QuoteButton({ stepNumber, cardTitle, section, sectionLabel }: Props) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const hasInProgress = useShipAttackStore(s => s.steps.some(s => s.status === "in_progress"))
  if (hasInProgress) return null

  const onClick = async () => {
    let content_snapshot: string
    if (section === "whole_card") {
      content_snapshot = queryClient.getQueryData(["step-summary", sessionId, stepNumber]) ?? ""
    } else {
      const files = outputFiles.get(stepNumber)?.files ?? []
      content_snapshot = files.map(f => `- ${f.fileName}`).join("\n")
    }
    useQuoteDraftStore.getState().add(sessionId, {
      id: nanoid(),
      step_number: stepNumber,
      card_title: cardTitle,
      section,
      section_label: sectionLabel,
      content_snapshot,
    })
  }

  return <button onClick={onClick}>引用</button>
}
```

**ChatInput 接入**：

```tsx
<ChatInput
  slotAboveTextarea={sessionId && <QuoteChipList sessionId={sessionId} />}
  externalDraft={...}   // 见 4.5
  ...
/>
```

### 4.7 What-if 发送路径（R5）

```typescript
// use-ship-attack-send.ts
export function useShipAttackSend() {
  // ...
  const handleSend = async (message: MessageContent, ...) => {
    const quotes = useQuoteDraftStore.getState().drafts[sessionId]
    if (quotes?.length) {
      const from_step = Math.min(...quotes.map(q => q.step_number))
      const lastStep = Math.max(...steps.map(s => s.stepNumber))
      // 从 stepRanges 推出 step ≥ from_step 的所有消息 entry_ids
      const deprecate_entry_ids = deriveDeprecateEntryIds(stepRanges, messages, from_step)
      useShipAttackStore.getState().markRerunning(from_step, lastStep)
      await socket.send(sessionId, message, mode, {
        whatif: { from_step, quotes, deprecate_entry_ids },
      })
      useQuoteDraftStore.getState().clear(sessionId)
    } else {
      await originalSend(message, mode)
    }
  }
}

// use-deprecate-entry-ids.ts
//
// 目标：按步骤"区间"精确筛选（不是按时间尾段一刀切）。
// 已知：stepRanges 只提供每个 step 的 startIndex，没有 endIndex。
// 推导：按 startIndex 升序排序后，每段的结束索引 = 下一段的 startIndex；末段 = messages.length。
// 只收集 stepNumber >= fromStep 的那些段的消息 id。
// 不归属任何 step 的消息（闲聊追问、前次 whatif 的元消息）保留，不作废。
export function deriveDeprecateEntryIds(
  stepRanges: StepMessageRange[],
  messages: ChatMessage[],
  fromStep: number,
): string[] {
  if (stepRanges.length === 0) return []

  const sorted = [...stepRanges].sort((a, b) => a.startIndex - b.startIndex)
  const ids: string[] = []

  for (let i = 0; i < sorted.length; i++) {
    const range = sorted[i]
    if (range.stepNumber < fromStep) continue
    const nextStart = sorted[i + 1]?.startIndex ?? messages.length
    for (let j = range.startIndex; j < nextStart; j++) {
      const msg = messages[j]
      if (msg) ids.push(msg.entry_id)
    }
  }
  return ids
}
```

`socket.send` 签名扩展（`web/packages/core/src/api/socket.ts`）：第四参数新增可选 `extras: { whatif?: { from_step, quotes, deprecate_entry_ids } }`。

### 4.8 多方案并行（R2）

```typescript
// ParallelLaunchDialog.tsx
export function ParallelLaunchDialog({ modes, initialText, onLaunch, onClose }: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [baseText, setBaseText] = useState(initialText ?? "")
  // ...
  const handleLaunch = () => {
    const picks = modes.filter(m => selected.has(m.id))
    onLaunch(picks, baseText)
  }
  return (
    <Dialog>
      {modes.map(m => <Checkbox ... />)}
      <Textarea value={baseText} onChange={e => setBaseText(e.target.value)} placeholder="基准任务描述..." />
      <Button disabled={selected.size === 0}>启动 {selected.size} 个方案</Button>
    </Dialog>
  )
}
```

**initialText 预填**：从 4.5 的 `useChatDraftStore.drafts[currentSessionId]` 读当前草稿。

启动逻辑：

```typescript
// session-store 只有 activeSessionId，没有 activeSession 字段。
// 拿当前 session 对象要么用 sessions.find(...)，要么用现成的 useSession() hook。
async function launch(picks: ParallelMode[], baseText: string) {
  const state = useSessionStore.getState()
  const currentSession = state.sessions.find(s => s.id === state.activeSessionId)
  const templateId = currentSession?.template_id
  for (const mode of picks) {
    const { session_id } = await sessionsApi.createSession(`${mode.name}方案`, templateId)
    const message = `${mode.prompt_hint}\n\n${baseText || `使用 ${skillName} 规划一套方案`}`
    getSocket().send(session_id, message, "executing")
  }
}
```

### 4.9 附件预览（R6）

**`UserMessageBubble.tsx:74` 附近**：当前直接渲染 `<img src={url} />`，改为：

```tsx
<button onClick={() => openImageLightbox(url)} className="...">
  <img src={url} ... />
</button>
```

**`MessageFileAttachmentList.tsx` + `TextAttachmentPills.tsx`**：`<div>` pill → `<button>`，onClick 按扩展名分派：

```typescript
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".bmp", ".svg", ".heic", ".avif",
                    ".gif", ".webp", ".apng"]  // 动图也走 Lightbox，<img> 自动播放
const TEXT_EXTS  = [".md", ".json", ".txt", ".yaml", ".yml"]

function dispatchPreview(filename: string, url: string) {
  const lower = filename.toLowerCase()
  if (IMAGE_EXTS.some(e => lower.endsWith(e))) return openImageLightbox(url)
  if (TEXT_EXTS.some(e => lower.endsWith(e))) return openFilePreviewDialog({ mode: "text", url, filename })
  return openFilePreviewDialog({ mode: "default", url, filename })
}
```

**ImageLightbox 位置**：从 `ship-attack/right/ImageLightbox.tsx` 移到 `web/packages/core/src/components/chat/ImageLightbox.tsx`。内部仍用 `<img>`，动图自动播放，不需改渲染逻辑。

## 5. API 与事件

### 5.1 REST

```
GET /api/skills/{skill_id}
Response 增加字段：
  "stages": [{ "id": str, "name": str, "steps": [{"n": int, "label": str}, ...] }, ...] | []
  "parallel_modes": [{ "id": str, "name": str, "prompt_hint": str }, ...] | []
```

### 5.2 Socket.IO

`chat:send` payload 扩展可选 `whatif` 字段：

```typescript
chat:send {
  sessionId: string,
  message: MessageContent,
  mode: "planning" | "executing",
  whatif?: {
    from_step: number,
    quotes: QuoteRef[],
    deprecate_entry_ids: string[],   // 前端提供，免后端推导
  }
}
```

server 侧收到含 `whatif` 的事件分派到 `WhatIfRerunService.start(...)`。

### 5.3 任务状态事件

重跑时 `WhatIfRerunService` 批量 emit `task_update(step[from_step..END] = pending)`。前端 `TaskStore` 原样消费，`StageStepBar` 天然变"未开始"。UI 通过 `useShipAttackStore.rerunningSteps` 的本地标记区分"真未开始"和"重跑中"视觉态（黄色 refresh-ccw vs 灰圆）。

## 6. 测试策略

### 6.1 后端

`tests/test_skill_registry_stages.py`：
- 完整 stages（含 `steps: [{n, label}]`）+ parallel_modes 解析
- 缺字段回退空 tuple
- stages.steps 引用不存在的 n → warn 不 fail
- step 元素缺 n 或 label → 跳过该元素

`tests/test_history_mark_deprecated.py`：
- `mark_deprecated()` append event 条目
- `ContextBuilder` 给 deprecated 条目加前缀

`tests/test_whatif_rerun.py`：
- 10 个 task，from_step=3 → task[3..10] → pending
- 历史 entry 按 `deprecate_entry_ids` 打标记（通过 history events 断言）
- step 目录被改名
- prompt 包含"不要复用旧结论"文本

### 6.2 前端

Vitest：
- `useStageGroups` 四态聚合
- `useStepManifestView` 合成：无 stages 回退；有 stages + 部分 runtime → 完整骨架；runtime 有 stepTitle 则优先
- `useSessionSkillMeta` 长度 0 / 1 / >1 三种 error 情况
- `useQuoteDraftStore` add/remove/clear
- `deriveDeprecateEntryIds`：从 stepRanges + messages 算 ids
- `ParallelLaunchDialog` 勾选 N 个 → onLaunch 被调 N 次，含 baseText
- `QuoteButton` 可见性门控

### 6.3 流式/历史一致性（CLAUDE.md 约定）

whatif 重跑场景双通道验证：
- 流式通道跑一轮，观察 `StageStepBar` 最终状态
- 刷新页面走 REST 历史加载，比对渲染
- 关注点：deprecated 标记在历史回放时正确复原

## 7. 安全与权限

- `parallel_modes.prompt_hint` 作为用户消息注入，不走 system prompt
- `QuoteRef.content_snapshot` 按 session 隔离
- whatif 目录改名只在 session 工作目录内
- `deprecate_entry_ids` 前端提供，后端按 session 范围校验，不信任跨 session 的 id

## 8. 性能与回退

- `StageStepBar` 未声明 stages 时 `useStageGroups` 返回 null 回退
- 引用按钮仅在 `!hasInProgress` 时渲染
- whatif 重置 task 时 batch 发送事件
- 全屏用 CSS 显隐，组件不重挂载
- manifest 合成层 `useMemo` 避免重算
- 草稿 store 按 session id 隔离，切换 session 不串

## 9. 分阶段落地

见 tasks.md 的 PR 拆分与任务列表。

# 移动端聊天文件查看 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

对应文档：[requirements.md](./requirements.md) · [design.md](./design.md)

**目标：** 让移动端聊天详情页能查看会话生成的文件——点消息文件卡全屏预览，右上角按钮展开右侧文件树抽屉，点文件树中的文件全屏预览。

**架构：** 最大化复用桌面既有实现（`FileTree` / `openSessionFileInPreview` / `PreviewPanel`，只用不改）。移动端新增：右侧文件抽屉、全屏预览层、一个 `mobilePreviewOpen` store 标志（保证全屏预览只在用户主动点击时打开）。唯一动到的共享代码是 `FileDeliveryCards` 加几行移动端分支。

**技术栈：** React 19 + TypeScript + Vite + Tailwind CSS 4 + Zustand + TanStack Query + radix-ui + Biome

## 全局约束

- 工作目录：所有前端命令在 `web/` 下执行；文件路径以仓库根 `blade-agent/` 为基准
- 分支：`feat/mobile-web-chat`（当前分支，本功能属聊天 PR 的一部分；spec 已提交）
- 代码风格：Biome —— 行宽 100、双引号、**不写分号**
- 中文文案面向财务/法务/市场/产品等非技术人员，使用业务语言，禁止技术术语
- **禁止使用原生 `fetch` 调用后端 API**（复用的既有函数已合规，不要改）
- **禁止滥用 `useEffect` / `useRef`**：派生状态用 `useMemo`，数据获取用 `useQuery`，状态管理用 Zustand
- **Zustand selector 禁止返回新对象/数组**：拆成多个原子 selector
- **禁止引入外部 CDN 资源**，也不新增第三方依赖（抽屉/预览层用已有的 `radix-ui`）
- 断点统一为 `max-width: 767px`
- 所有可交互元素点击区不小于 44×44 CSS 像素；顶栏/抽屉 `env(safe-area-inset-top)`，抽屉底部 `env(safe-area-inset-bottom)`
- **`FileTree` / `PreviewPanel` / `openSessionFileInPreview` / `listDir` 只用不改**——不修改它们的对外行为
- **`src/agent/` 是 vendored agent 代码，不要引入 app 专属 hook（如 `@/hooks/*`）**；`FileDeliveryCards` 的移动端判断用点击时同步读 `window.matchMedia`
- 提交信息：英文前缀 + 中文正文；**禁止**写入 `Generated with Claude Code` 或 `Co-Authored-By: Claude`
- 验证 = `pnpm typecheck` + `pnpm lint` + 手动步骤（文件预览 DOM 重、懒加载多，本计划不新建单测）

## 文件结构

**新建：**

| 路径 | 职责 |
|---|---|
| `web/apps/web/src/components/mobile/MobileFileDrawer.tsx` | 右侧滑出的文件树抽屉，内嵌 `FileTree` |
| `web/apps/web/src/components/mobile/MobileFilePreview.tsx` | 全屏文件预览层，内嵌 `PreviewPanel` |

**修改：**

| 路径 | 改动 |
|---|---|
| `web/apps/web/src/agent/stores/ui-store.ts` | 新增 `mobilePreviewOpen` 状态与 `setMobilePreviewOpen` |
| `web/apps/web/src/components/mobile/MobileChatPage.tsx` | 顶栏文件按钮 + 抽屉 + 预览层 + `handleOpenFile` 接线 |
| `web/apps/web/src/agent/components/chat/FileDeliveryCards.tsx` | 移动端点击文件卡后打开全屏预览（几行分支） |

---

## 任务 1：ui-store 新增 mobilePreviewOpen 标志

**文件：**
- 修改：`web/apps/web/src/agent/stores/ui-store.ts`

**接口：**
- 消费：无
- 产出：
  ```ts
  // useUiStore 状态新增
  mobilePreviewOpen: boolean
  setMobilePreviewOpen: (open: boolean) => void
  ```
  任务 2/3/4/5 都会用到

**背景：** 这是需求 3 的实现关键——全屏预览只由用户主动操作驱动。智能体流式中自动展示文件走既有 `upsertArtifact`，不碰这个标志。`useUiStore` 是普通 zustand `create<UiState>()((set) => ({...}))`。

- [ ] **步骤 1：接口声明中新增状态字段**

在 `ui-store.ts` 的 `interface UiState` 中，找到这一行：

```ts
  /** 文件区顶栏的「预览 / 代码」切换；由顶栏驱动，CollabEditor 受控消费。 */
  filePreviewMode: FilePreviewMode
```

在它**之后**插入：

```ts
  /** 移动端全屏文件预览是否打开；仅在用户主动点击文件卡/文件树时置 true，智能体自动展示文件不触发。 */
  mobilePreviewOpen: boolean
```

- [ ] **步骤 2：接口声明中新增 setter**

在 `interface UiState` 中找到这一行：

```ts
  /** Switch to a tab by index */
  setActiveArtifact: (index: number) => void
```

在它**之后**插入：

```ts
  /** 打开/关闭移动端全屏文件预览 */
  setMobilePreviewOpen: (open: boolean) => void
```

- [ ] **步骤 3：初始状态新增字段**

在 `create<UiState>()((set) => ({` 之后的初始值区，找到：

```ts
  filePreviewMode: "preview",
  theme: storedTheme,
```

在 `filePreviewMode: "preview",` **之后**插入：

```ts
  mobilePreviewOpen: false,
```

- [ ] **步骤 4：新增 setter 实现**

找到 `setActiveArtifact` 的实现（形如 `setActiveArtifact: (index) => ...`）。在它**之后**（同级，逗号分隔）插入：

```ts
  setMobilePreviewOpen: (open) => set({ mobilePreviewOpen: open }),
```

- [ ] **步骤 5：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

- [ ] **步骤 6：提交**

```bash
git add web/apps/web/src/agent/stores/ui-store.ts
git commit -m "feat(stores): ui-store 新增移动端全屏预览开关"
```

_需求：3_

---

## 任务 2：MobileFileDrawer 文件树抽屉

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileFileDrawer.tsx`

**接口：**
- 消费：`FileTree`（`@/agent/components/workspace/FileTree`，已确认 `export function FileTree`，props `{ sessionId, readOnly, enableEditor, allowDelete, onOpenFile, listDir?, rootPath? }`）
- 产出：
  ```tsx
  // ListDirFn 直接从 FileTree 的 props 派生，保证类型与之完全一致、不漂移
  type ListDirFn = NonNullable<ComponentProps<typeof FileTree>["listDir"]>
  interface MobileFileDrawerProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    sessionId: string
    listDir?: ListDirFn
    onOpenFile: (path: string, name: string) => void | Promise<void>
  }
  export function MobileFileDrawer(props: MobileFileDrawerProps): JSX.Element
  ```
  任务 4 使用

**说明：** 镜像左侧历史抽屉（`MobileSessionDrawer`）但从**右侧**滑入，避开 iOS 左缘返回手势。抽屉体内嵌只读 `FileTree`。`listDir` 透传给 `FileTree`（缺省即用其默认会话工作区列举），为软件工厂复用留口（需求 4）。

- [ ] **步骤 1：实现 MobileFileDrawer**

创建 `web/apps/web/src/components/mobile/MobileFileDrawer.tsx`：

```tsx
import { FileTree } from "@/agent/components/workspace/FileTree"
import { X } from "lucide-react"
import type { ComponentProps } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"

type ListDirFn = NonNullable<ComponentProps<typeof FileTree>["listDir"]>

interface MobileFileDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  listDir?: ListDirFn
  onOpenFile: (path: string, name: string) => void | Promise<void>
}

export function MobileFileDrawer({
  open,
  onOpenChange,
  sessionId,
  listDir,
  onOpenFile,
}: MobileFileDrawerProps) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:fade-in data-[state=closed]:fade-out" />
        <DialogPrimitive.Content
          className="fixed inset-y-0 right-0 z-50 flex w-[84vw] max-w-[360px] flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-xl duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DialogPrimitive.Title className="sr-only">文件</DialogPrimitive.Title>
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
            <span className="text-sm font-medium text-[hsl(var(--foreground))]">文件</span>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
            >
              <X size={18} />
            </DialogPrimitive.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            <FileTree
              sessionId={sessionId}
              readOnly
              enableEditor={false}
              allowDelete={false}
              onOpenFile={onOpenFile}
              listDir={listDir}
            />
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
```

- [ ] **步骤 2：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。若 `FileTree` 的 `listDir`/`onOpenFile` 类型与此处不符，以 `web/apps/web/src/agent/components/workspace/FileTree.tsx` 中 `FileTreeProps` 的实际定义为准调整，并在报告中记下。

此时组件未被引用，界面无变化，属预期。

- [ ] **步骤 3：提交**

```bash
git add web/apps/web/src/components/mobile/MobileFileDrawer.tsx
git commit -m "feat(ui): 新增移动端文件树抽屉"
```

_需求：2、4_

---

## 任务 3：MobileFilePreview 全屏预览层

**文件：**
- 创建：`web/apps/web/src/components/mobile/MobileFilePreview.tsx`

**接口：**
- 消费：任务 1 的 `mobilePreviewOpen` / `setMobilePreviewOpen`；`useUiStore` 的 `artifacts` / `activeArtifactIndex`；`PreviewPanel`（`@/components/preview/PreviewPanel`，props `{ artifacts, activeIndex }`）
- 产出：`export function MobileFilePreview(): JSX.Element | null` —— 任务 4 挂载

**说明：** 读 store 状态，`mobilePreviewOpen` 为 true 且有激活 artifact 时全屏渲染当前单个文件，避免 `PreviewPanel` 多标签在窄屏拥挤。关闭只置 `mobilePreviewOpen=false`，artifact 仍留在列表。

- [ ] **步骤 1：实现 MobileFilePreview**

创建 `web/apps/web/src/components/mobile/MobileFilePreview.tsx`：

```tsx
import { useUiStore } from "@/agent"
import { PreviewPanel } from "@/components/preview/PreviewPanel"
import { X } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

export function MobileFilePreview() {
  const open = useUiStore((state) => state.mobilePreviewOpen)
  const setOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const artifacts = useUiStore((state) => state.artifacts)
  const activeIndex = useUiStore((state) => state.activeArtifactIndex)
  const active = activeIndex >= 0 ? artifacts[activeIndex] : undefined

  if (!open || !active) return null

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex flex-col bg-[hsl(var(--background))]"
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-2 py-1">
            <div className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-[hsl(var(--foreground))]">
              {active.title ?? "文件"}
            </div>
            <DialogPrimitive.Close
              aria-label="关闭"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
            >
              <X size={18} />
            </DialogPrimitive.Close>
          </div>
          <DialogPrimitive.Title className="sr-only">{active.title ?? "文件预览"}</DialogPrimitive.Title>
          <div className="min-h-0 flex-1 overflow-auto">
            <PreviewPanel artifacts={[active]} activeIndex={0} />
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
```

- [ ] **步骤 2：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。若 `PreviewPanel` 的 props 名与 `{ artifacts, activeIndex }` 不符，以 `web/apps/web/src/components/preview/PreviewPanel.tsx` 的实际签名为准调整并记录。

- [ ] **步骤 3：提交**

```bash
git add web/apps/web/src/components/mobile/MobileFilePreview.tsx
git commit -m "feat(ui): 新增移动端全屏文件预览层"
```

_需求：1、3_

---

## 任务 4：MobileChatPage 接线（入口 B：文件树抽屉）

**文件：**
- 修改：`web/apps/web/src/components/mobile/MobileChatPage.tsx`

**接口：**
- 消费：任务 2 的 `MobileFileDrawer`、任务 3 的 `MobileFilePreview`、任务 1 的 `setMobilePreviewOpen`；`@/agent` 的 `useSessionStore`/`useUiStore`（已确认导出）；`openSessionFileInPreview`（**未从 `@/agent` 顶层导出，必须从 `@/agent/lib/open-session-file` 导入**）
- 产出：手机聊天详情页顶栏出现文件按钮，点开抽屉浏览文件树、点文件全屏预览

**说明：** 完成后**入口 B（文件树）全链路可用**。`MobileShell` 已有 `actions` 槽，文件按钮通过它传入，`MobileShell` 无需改动。

- [ ] **步骤 1：改写 MobileChatPage.tsx**

将 `web/apps/web/src/components/mobile/MobileChatPage.tsx` 整体替换为：

```tsx
import { useSessionStore, useUiStore } from "@/agent"
import { ChatView } from "@/agent/components/chat"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { FolderClosed } from "lucide-react"
import { useState } from "react"
import { MobileComposer } from "./MobileComposer"
import { MobileFileDrawer } from "./MobileFileDrawer"
import { MobileFilePreview } from "./MobileFilePreview"
import { MobileShell } from "./MobileShell"

export function MobileChatPage() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const title = useSessionStore(
    (state) => state.sessions.find((session) => session.id === state.activeSessionId)?.intent,
  )
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const setMobilePreviewOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)

  if (!activeSessionId) {
    return (
      <MobileShell title="Blade AI">
        <div className="grid flex-1 place-items-center text-sm text-[hsl(var(--muted-foreground))]">
          暂无活跃会话
        </div>
      </MobileShell>
    )
  }

  const handleOpenFile = async (path: string, name: string) => {
    await openSessionFileInPreview(activeSessionId, path, name, pushArtifact)
    setMobilePreviewOpen(true)
    setFileDrawerOpen(false)
  }

  return (
    <MobileShell
      title={title?.trim() || "新会话"}
      actions={
        <button
          type="button"
          aria-label="查看文件"
          onClick={() => setFileDrawerOpen(true)}
          className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
        >
          <FolderClosed size={20} />
        </button>
      }
    >
      <ChatView
        sessionId={activeSessionId}
        components={{ Composer: MobileComposer }}
        classNames={{
          root: "flex-1",
          messageListContent: "px-3",
        }}
      />
      <MobileFileDrawer
        open={fileDrawerOpen}
        onOpenChange={setFileDrawerOpen}
        sessionId={activeSessionId}
        onOpenFile={handleOpenFile}
      />
      <MobileFilePreview />
    </MobileShell>
  )
}
```

- [ ] **步骤 2：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

DevTools 设备模拟（iPhone）打开一个有生成文件的会话 `/chat/<id>`：
1. 顶栏右上角出现文件夹图标按钮
2. 点它 → 右侧抽屉滑出，文件树加载工作区目录
3. 展开目录 → 懒加载子项
4. 点一个文件 → 抽屉关闭 + 全屏预览该文件
5. 点预览关闭 → 回到聊天
6. 左侧汉堡历史抽屉与右侧文件抽屉互不干扰

- [ ] **步骤 3：提交**

```bash
git add web/apps/web/src/components/mobile/MobileChatPage.tsx
git commit -m "feat(ui): 移动端聊天页接入文件树抽屉与全屏预览"
```

_需求：1、2、3、5_

---

## 任务 5：FileDeliveryCards 移动端分支（入口 A：文件卡）

**文件：**
- 修改：`web/apps/web/src/agent/components/chat/FileDeliveryCards.tsx`

**接口：**
- 消费：任务 1 的 `setMobilePreviewOpen`（经 `useUiStore.getState()`）
- 产出：手机上点消息文件卡直接打开全屏预览

**说明：** 文件卡点击已 `uiStore.pushArtifact(target)`（既有）。移动端在此基础上加最小分支。**不引入 app hook**——`src/agent/` 是 vendored 代码，用点击时同步读 `window.matchMedia` 判断移动端，避免耦合。桌面（非移动）行为完全不变。已确认 `handleOpen`（约 86 行）内是 `const uiStore = useUiStore.getState()`，故直接用 `uiStore.setMobilePreviewOpen(true)`。

- [ ] **步骤 1：定位现有 push 调用**

在 `web/apps/web/src/agent/components/chat/FileDeliveryCards.tsx` 中找到文件卡打开处理里的这一行（`handleOpen` 内，约 90 行）：

```tsx
      uiStore.pushArtifact(target)
```

同一函数开头已有 `const uiStore = useUiStore.getState()`（约 86 行）。

- [ ] **步骤 2：在其后追加移动端分支**

将该行替换为：

```tsx
      uiStore.pushArtifact(target)
      // 移动端（≤767px）：点击文件卡即打开全屏预览。用 matchMedia 同步判断，
      // 避免把 app 专属 hook 引入 vendored 的 src/agent 代码。断点与 use-is-mobile 保持一致。
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
        uiStore.setMobilePreviewOpen(true)
      }
```

`uiStore` 即函数开头的 `useUiStore.getState()` 结果，`setMobilePreviewOpen` 是任务 1 新增的 action。文件顶部已 `import { useUiStore } from "../../stores/ui-store"`，无需新增 import。

- [ ] **步骤 3：验证**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过。

DevTools 设备模拟（iPhone）打开一个有文件交付卡的会话：
1. 点消息里的文件卡 → 全屏预览打开
2. 关闭预览 → 回到聊天

桌面浏览器（宽度 > 767px）打开同一会话：
3. 点文件卡 → 行为与改动前一致（打开右侧栏，**不**弹全屏）

- [ ] **步骤 4：提交**

```bash
git add web/apps/web/src/agent/components/chat/FileDeliveryCards.tsx
git commit -m "feat(chat): 移动端点击文件卡打开全屏预览"
```

_需求：1、3、5_

---

## 任务 6：验证与收尾

**文件：**
- 无（仅验证）

**接口：**
- 消费：任务 1-5 的全部产出
- 产出：可交付的移动端文件查看

- [ ] **步骤 1：全量静态检查**

```bash
cd web && pnpm typecheck && pnpm lint
```

预期：均通过，零报错。

- [ ] **步骤 2：桌面端回归**

桌面浏览器（宽度 > 768px）确认与改动前一致：
1. 文件卡点击 → 打开右侧栏预览
2. 右侧栏文件树、artifacts 标签、预览渲染正常
3. `mobilePreviewOpen` 对桌面无任何影响（桌面不读它）

- [ ] **步骤 3：移动端手动验收**

手机连同一 WiFi 打开 `http://<开发机IP>:5927`，进入一个有生成文件的会话，逐项确认：

| # | 验收项 | 预期 |
|---|---|---|
| 1 | 点消息文件卡 | 全屏预览打开，按类型正确渲染（至少测：代码、Markdown、图片、PDF）|
| 2 | 顶栏文件按钮 → 抽屉 | 右侧滑出，文件树加载工作区 |
| 3 | 展开目录 | 懒加载子项 |
| 4 | 点树中文件 | 抽屉关闭 + 全屏预览 |
| 5 | 流式对话中智能体生成文件 | **不弹全屏**，仅出现在文件树/列表 |
| 6 | 关闭预览 | 回到聊天，文件仍在树中 |
| 7 | 左右两个抽屉 | 互不干扰，各自开合 |
| 8 | 竖屏各尺寸 | 无横向滚动 |

- [ ] **步骤 4：记录遗留项**

在报告中记录（不在本期修复）：Office 重预览（Excel/PPT/Word）窄屏排版、硬件返回键关预览。若手动验收发现阻塞性问题，回到对应任务修复。

_需求：1、2、3、5_

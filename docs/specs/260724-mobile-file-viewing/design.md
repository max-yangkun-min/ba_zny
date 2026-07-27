# 技术设计文档

对应需求文档：[requirements.md](./requirements.md)

## 一、架构概览

移动端聊天详情页在现有 `MobileChatPage`（仅 `ChatView`）之上，增加"查看会话生成文件"能力。核心策略是**最大化复用桌面既有实现**：文件树、文件解析、预览渲染三层全部沿用，移动端只新增"壳"——一个右侧文件抽屉、一个全屏预览层，以及连接两者的少量状态。

```mermaid
graph TB
    subgraph New["移动端新增"]
        Btn["顶栏右侧文件按钮"]
        Drawer["MobileFileDrawer 右侧抽屉"]
        Preview["MobileFilePreview 全屏预览层"]
        Flag["ui-store: mobilePreviewOpen 标志"]
    end
    subgraph Reuse["复用层（只用不改）"]
        Tree["FileTree 工作区文件树"]
        ListDir["sessionsApi.listDir 懒加载目录"]
        OpenFile["openSessionFileInPreview 解析+push"]
        Panel["PreviewPanel 按类型分派渲染"]
        Store["useUiStore.artifacts / pushArtifact"]
    end

    Btn --> Drawer
    Drawer --> Tree
    Tree --> ListDir
    Tree -->|"onOpenFile(path,name)"| OpenFile
    OpenFile --> Store
    OpenFile --> Flag
    Flag --> Preview
    Preview --> Panel
    Panel --> Store
```

已确认的复用点接口：
- `FileTree`（`src/agent/components/workspace/FileTree.tsx`）：`{ sessionId, readOnly, onOpenFile, listDir?, rootPath? }`。传入 `onOpenFile` 时它只回调、不自行 push，懒加载/展开/图标/流式刷新它内部已处理。
- `openSessionFileInPreview(sessionId, filePath, fileName, pushArtifact, shouldOpen?)`（`src/agent/lib/open-session-file.ts`）：解析路径为 `PreviewTarget` 并 `pushArtifact`（会激活为当前 artifact）。
- `PreviewPanel({ artifacts, activeIndex })`（`src/components/preview/PreviewPanel.tsx`）：按 `artifacts[activeIndex].type` 分派到具体预览组件。
- `useUiStore`：`artifacts: PreviewTarget[]`、`activeArtifactIndex`、`pushArtifact(target)`。

## 二、组件设计

新增文件位于 `web/apps/web/src/components/mobile/`。

### 2.1 ui-store：新增 mobilePreviewOpen 标志

在 `useUiStore` 增加：

```ts
mobilePreviewOpen: boolean            // 默认 false
setMobilePreviewOpen: (open: boolean) => void
```

这是需求 3 的实现关键：全屏预览的开闭**只由用户主动操作驱动**。智能体流式中自动展示文件走的是既有 `upsertArtifact`，不碰这个标志，因此不会弹出全屏预览。桌面端不读这个标志，零影响。

### 2.2 MobileFileDrawer

右侧滑出的文件区抽屉，基于 `radix-ui` 的 `Dialog`（与左侧历史抽屉同款，但从右侧滑入）。

```tsx
interface MobileFileDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  listDir?: (sessionId: string, dirPath: string) => Promise<FileEntry[]>  // 缺省用 FileTree 默认
  onOpenFile: (path: string, name: string) => void | Promise<void>
}
```

- 抽屉体内嵌 `<FileTree sessionId={sessionId} readOnly enableEditor={false} allowDelete={false} onOpenFile={onOpenFile} listDir={listDir} />`
- 顶部标题栏 + 关闭按钮；`env(safe-area-inset-top/bottom)` 内边距；44px 点击区
- 从**右侧**滑入（`right-0`、`slide-in-from-right`），避开左侧历史抽屉与 iOS 左缘返回手势
- `listDir` 透传给 `FileTree`：聊天不传（用默认会话工作区列举），软件工厂后续传项目版 → 满足需求 4

### 2.3 MobileFilePreview

全屏预览层，读取 store 状态渲染。

```tsx
export function MobileFilePreview(): JSX.Element | null
```

- 读 `mobilePreviewOpen`、`artifacts`、`activeArtifactIndex`
- `mobilePreviewOpen === false` 或无激活 artifact 时返回 `null`
- 打开时：基于 `radix-ui` `Dialog` 的全屏 `Content`（`inset-0`），顶部为文件名（`active.title`）+ 关闭按钮，主体渲染 `<PreviewPanel artifacts={[active]} activeIndex={0} />`
- 只喂**当前单个** artifact（不传整个数组），避免 `PreviewPanel` 顶部多标签在窄屏拥挤
- 关闭按钮调用 `onClose`：`setMobilePreviewOpen(false)` 收起预览，并 `setFileDrawerOpen(true)` 自动打开文件树抽屉，便于用户继续查看其它文件；artifact 仍留在 `artifacts` 列表，下次仍可从文件树/文件卡再次打开
- `env(safe-area-inset-*)` 内边距

### 2.4 MobileChatPage 接线

在现有 `MobileChatPage` 中：

```tsx
const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
const pushArtifact = useUiStore((s) => s.pushArtifact)
const setMobilePreviewOpen = useUiStore((s) => s.setMobilePreviewOpen)

const handleOpenFile = async (path: string, name: string) => {
  await openSessionFileInPreview(sessionId, path, name, pushArtifact)
  setMobilePreviewOpen(true)
  setFileDrawerOpen(false)
}

return (
  <MobileShell
    title={...}
    actions={
      <button aria-label="查看文件" onClick={() => setFileDrawerOpen(true)} className="grid h-11 w-11 ...">
        <FolderClosed size={20} />
      </button>
    }
  >
    <ChatView sessionId={sessionId} components={{ Composer: MobileComposer }} classNames={...} />
    <MobileFileDrawer
      open={fileDrawerOpen}
      onOpenChange={setFileDrawerOpen}
      sessionId={sessionId}
      onOpenFile={handleOpenFile}
    />
    <MobileFilePreview />
  </MobileShell>
)
```

- 文件按钮通过 `MobileShell` 现有的 `actions` 槽传入，`MobileShell` **无需改动**
- `MobileFileDrawer` 与 `MobileFilePreview` 作为 `MobileShell` 内容的兄弟节点渲染；两者都是 Radix `Dialog` Portal，挂载位置不影响显示

### 2.5 唯一动到的共享代码：FileDeliveryCards（入口 A）

`FileDeliveryCards`（`src/agent/components/chat/FileDeliveryCards.tsx`）的文件卡点击已 `uiStore.pushArtifact(target)`。移动端在此基础上加最小分支：

```tsx
const isMobile = useIsMobile()
// handleOpen 内，pushArtifact(target) 之后：
if (isMobile) {
  useUiStore.getState().setMobilePreviewOpen(true)
}
```

桌面 `isMobile === false`，行为与改动前完全一致（只 push，打开右侧栏）。

## 三、数据流

**入口 A —— 点消息文件卡：**
1. `FileDeliveryCards.handleOpen` → `resolveSessionFilePreviewTarget` → `pushArtifact`（激活为当前 artifact）
2. 移动端额外 `setMobilePreviewOpen(true)`
3. `MobileFilePreview` 观察到标志与激活 artifact → 全屏渲染

**入口 B —— 文件树抽屉：**
1. 点顶栏文件按钮 → `setFileDrawerOpen(true)` → `MobileFileDrawer` 打开 → `FileTree` 懒加载工作区目录
2. 点树中文件 → `FileTree` 回调 `onOpenFile(path, name)`
3. `handleOpenFile` → `openSessionFileInPreview`（push 并激活）→ `setMobilePreviewOpen(true)` → `setFileDrawerOpen(false)`
4. `MobileFilePreview` 全屏渲染

**智能体自动展示（不打断）：**
- 智能体流式中 `upsertArtifact` 追加/更新 artifact，**不调用** `setMobilePreviewOpen` → 全屏预览保持关闭，只是文件出现在文件区/artifacts 列表里。满足需求 3。

## 四、软件工厂复用路径（本期只留接口，不接入）

`MobileFileDrawer` 与 `MobileFilePreview` 不绑定通用聊天：
- 抽屉接受 `sessionId` + 可选 `listDir`；工厂后续传其项目版目录列举（对应桌面 `/api/agent-board/projects/{id}/files/...` 的封装）即可复用同一棵树
- 预览层只依赖 `useUiStore.artifacts`，与文件来源无关
- 因此软件工厂移动端"查看文件"届时无需重写抽屉/预览，只需提供项目版 `listDir` 与入口按钮

## 五、错误与边界处理

- **文件解析失败**：`openSessionFileInPreview` 内部 `try/catch`（文件可能已不存在），静默不打开，沿用既有行为
- **空工作区**：`FileTree` 自身渲染空状态；抽屉不额外处理
- **不可预览类型**：`PreviewPanel` 的既有分派会走 `DownloadPreview` 等兜底组件
- **只读**：`readOnly enableEditor={false} allowDelete={false}`，移动端不触发编辑/删除/分享路径

## 六、测试策略

`apps/web` 现已有少量 vitest 测试（随最新 main 引入），但文件预览涉及大量 DOM 与懒加载组件，本期**不为此新增测试基建**，采用：

1. **静态检查**：`pnpm typecheck` + `pnpm lint` 全过
2. **桌面回归**：确认 `FileDeliveryCards` 在桌面（`isMobile=false`）行为不变；`FileTree`/`PreviewPanel` 未改
3. **移动端手动验收**（真机 + DevTools 设备模拟）：
   - 点消息文件卡 → 全屏预览正确渲染各类型（至少覆盖：代码、Markdown、图片、PDF）
   - 顶栏文件按钮 → 右侧抽屉 → 文件树懒加载 → 展开目录 → 点文件 → 抽屉关闭 + 全屏预览
   - 流式对话中智能体生成文件 → **不弹全屏**，仅出现在文件区
   - 关闭预览 → 自动打开文件树抽屉，便于继续查看其它文件，文件仍在树/列表中
   - 左侧历史抽屉与右侧文件抽屉互不干扰
   - 竖屏各尺寸无横向滚动

## 七、安全考虑

- 文件访问沿用既有 `/api/sessions/{id}/files/...` 鉴权路径（`apiFetch` 携带 token），本期不新增任何绕过
- 移动端只读，不引入编辑/删除/分享等写路径
- 不新增第三方依赖，抽屉/预览层基于已有 `radix-ui`

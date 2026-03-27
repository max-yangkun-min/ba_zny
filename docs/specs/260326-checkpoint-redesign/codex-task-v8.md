# Codex 任务 V8：历史回溯改为底部 hover 弹出

读取以下文件：
- web/apps/web/src/components/layout/LeftPanel.tsx
- web/apps/web/src/components/session/SessionDetail.tsx

## 改动 1：LeftPanel.tsx

把 SessionDetail 从 border-t 独立块移到底部退出按钮那一行。

当前底部结构：
```tsx
{activeSession && (
  <div className="border-t">
    <SessionDetail session={activeSession} />
  </div>
)}
<div className="border-t px-3 py-3">
  <div className="flex justify-end">
    <button onClick={logout}>退出</button>
  </div>
</div>
```

改为：
```tsx
<div className="border-t px-3 py-3">
  <div className="flex items-center justify-between">
    {activeSession ? (
      <SessionDetail session={activeSession} />
    ) : (
      <span />
    )}
    <button onClick={logout}>退出</button>
  </div>
</div>
```

SessionDetail 和退出按钮在同一行，左右分布。

## 改动 2：SessionDetail.tsx 重构为 hover 触发器 + 弹出面板

整个组件改为：
- 默认只显示一个小的触发器：「历史回溯」文字 + HelpCircle 图标（跟现在标题一样的样式）
- 鼠标 hover 到触发器上时，在触发器**上方**弹出一个浮动面板，包含树形图
- 鼠标离开面板和触发器后，面板消失

实现方式：用一个 relative 容器 + 绝对定位的弹出面板，通过 CSS hover 或 state 控制显隐。

```tsx
export function SessionDetail({ session }) {
  const [open, setOpen] = useState(false)
  // ... 所有已有的 hooks 和 handler 保持不变

  return (
    <Tooltip.Provider delayDuration={200}>
      <div
        className="relative"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
      >
        {/* 触发器：一行文字 */}
        <div className="flex items-center gap-1.5 text-[10px] ...">
          <span>历史回溯</span>
          <Tooltip.Root>...</Tooltip.Root>  {/* 帮助图标保留 */}
        </div>

        {/* 弹出面板：在触发器上方 */}
        {open && hasHistory && (
          <div className="absolute bottom-full left-0 mb-2 w-64 rounded-xl border border-border bg-card p-3 shadow-xl">
            {/* 树形图，跟现在一样 */}
            <div className="flex max-h-52 justify-center overflow-y-auto ...">
              ...
            </div>
          </div>
        )}
      </div>
    </Tooltip.Provider>
  )
}
```

关键点：
- 弹出面板用 `absolute bottom-full left-0 mb-2` 定位在触发器上方
- onMouseEnter/onMouseLeave 控制显隐
- 面板和触发器在同一个容器内，鼠标在两者之间移动不会触发关闭
- 树形图的所有交互逻辑（点击节点、checkout 等）保持不变
- 没有历史时不弹出面板
- 移除外层 `space-y-3 px-3 py-3` 等间距样式，因为现在是内联在底部栏里

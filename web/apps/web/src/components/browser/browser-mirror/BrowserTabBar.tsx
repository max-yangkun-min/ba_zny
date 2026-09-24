import type { TabInfo } from "./browser-api"
import { tabBtn, toolBtn } from "./browser-mirror-styles"

// 标签栏：平铺所有标签页 + 新建按钮。点击/关闭/新建的权限判断（是否已接管）在调用方。
export function BrowserTabBar({
  tabs,
  target,
  onTabClick,
  onCloseTab,
  onNewTab,
}: {
  tabs: TabInfo[]
  target: string
  onTabClick: (id: string) => void
  onCloseTab: (id: string) => void
  onNewTab: () => void
}) {
  return (
    <div
      className="browser-mirror-tab-row"
      style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px 0", flex: "0 0 auto" }}
    >
      {/* 标签直接平铺，横向滚动兜住溢出。之前折叠成「浏览器 · N 个页面」再点开下拉，
          要多一次点击才看得到自己开了哪些页面，和真实浏览器的心智也对不上。 */}
      <div style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0, overflowX: "auto" }}>
        {tabs.map((tab) => (
          <div
            key={tab.id}
            // biome-ignore lint/a11y/useSemanticElements: 标签内含独立的关闭 button，不能整体用 button（button 不可嵌套）
            role="button"
            tabIndex={0}
            onClick={() => onTabClick(tab.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onTabClick(tab.id)
            }}
            title={tab.url}
            style={tabBtn(tab.id === target)}
          >
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {tab.title || tab.url || "about:blank"}
            </span>
            <button
              type="button"
              aria-label="关闭标签页"
              onClick={(e) => {
                e.stopPropagation()
                onCloseTab(tab.id)
              }}
              onMouseDown={(e) => e.stopPropagation()}
              style={{
                flex: "0 0 auto",
                width: 16,
                height: 16,
                lineHeight: "15px",
                textAlign: "center",
                borderRadius: 4,
                border: "none",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={onNewTab}
          title="新建标签页"
          aria-label="新建标签页"
          style={{ ...toolBtn, flex: "0 0 auto", width: 28, height: 28, padding: 0, fontSize: 15 }}
        >
          +
        </button>
      </div>
    </div>
  )
}

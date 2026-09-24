import type { CSSProperties } from "react"

// 标签等宽平分可用空间（对齐主流浏览器行为：标签数少时撑满整行、一起变宽；
// 撑到上限后多出的空间才留白；标签数多到连最小宽度都塞不下再靠横向滚动兜底）。
// flexBasis 用 0 而不是 auto——否则标题长的标签会在“分配多余空间”时抢到更多
// 宽度，标题短的反而更窄，跟真实浏览器里“新开的标签一律等宽”对不上。
export const tabBtn = (active: boolean): CSSProperties => ({
  display: "flex",
  alignItems: "center",
  gap: 6,
  flex: "1 1 0",
  minWidth: 72,
  maxWidth: 180,
  height: 28,
  padding: "0 8px",
  borderRadius: 6,
  cursor: "pointer",
  userSelect: "none",
  fontSize: 12,
  background: active ? "rgba(120,130,145,0.22)" : "transparent",
  color: active ? "var(--foreground, #e6e6e6)" : "var(--muted-foreground, #9aa4ae)",
  border: `1px solid ${active ? "rgba(120,130,145,0.4)" : "transparent"}`,
})

// flexShrink:0 + whiteSpace:nowrap 兜底：这些按钮是地址栏 flex 行里的子项，
// 容器被拖窄时默认会被压缩，中文标签又没有词边界，压到临界宽度就逐字换行
// （曾经在这发生过，参见画质选择器改造前的版本）。
export const toolBtn: CSSProperties = {
  height: 26,
  padding: "0 8px",
  fontSize: 12,
  borderRadius: 6,
  border: "1px solid var(--border, #3d444d)",
  background: "transparent",
  color: "var(--muted-foreground, #9aa4ae)",
  cursor: "pointer",
  flexShrink: 0,
  whiteSpace: "nowrap",
}

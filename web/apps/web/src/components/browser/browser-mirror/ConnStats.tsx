import { fmtRate } from "./browser-mirror-utils"

// 延迟/码率/fps 每帧都在变，位数也跟着变（7ms 和 156ms 宽度不一样）。外面套一个
// 固定 width（不是 minWidth——minWidth 只挡下限，数值一多还是会把盒子撑宽）+
// overflow hidden，渲染宽度彻底跟内容脱钩，挨着它的 flex 兄弟（比如地址栏里的
// 「前往」）就不会被带着左右跳。正常取值范围内不会触发裁切，只有极端值才会被
// 吃掉开头几位，可接受。inline-flex + justifyContent:flex-end 让内容贴着盒子
// 右边界（配合盒子本身贴着面板右侧 padding，数字就是顶到头的），gap 撑开三段
// 之间的间隔——原来单靠一个空格字符分隔「·」，挤在一起看不清。
export function ConnStats({ latency, bw, fps }: { latency: number | null; bw: number; fps: number }) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 6,
        width: "12.5em",
        overflow: "hidden",
        whiteSpace: "nowrap",
      }}
    >
      <span>{latency == null ? "—" : `${latency}ms`}</span>
      <span>·</span>
      <span>{fmtRate(bw)}</span>
      <span>·</span>
      <span>{fps}fps</span>
    </span>
  )
}

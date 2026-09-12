/**
 * 预览内容的局部等待态。
 *
 * 重预览器的 chunk 第一次下载需要时间，但等待不能是空白主体——用户看到空面板会
 * 以为文件坏了或点了没反应。外壳（页签栏、标题、滚动容器）保持不动，只有内容区
 * 显示这行提示；模块加载过一次之后就不再出现。
 */
export function PreviewLoading({ label = "正在加载预览..." }: { label?: string }) {
  return (
    <div className="flex h-full min-h-24 items-center justify-center px-6 py-8 text-sm text-[hsl(var(--muted-foreground))]">
      <p>{label}</p>
    </div>
  )
}

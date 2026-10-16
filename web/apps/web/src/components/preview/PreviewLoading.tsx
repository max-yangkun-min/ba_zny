export function PreviewLoading({ label = "正在加载预览..." }: { label?: string }) {
  return (
    <div className="flex h-full min-h-24 items-center justify-center px-6 py-8 text-sm text-muted-foreground">
      <p>{label}</p>
    </div>
  )
}

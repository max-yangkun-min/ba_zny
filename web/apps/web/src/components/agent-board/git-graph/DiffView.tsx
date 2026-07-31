// 朴素 diff 渲染：按行首字符染色。内容大小由服务端截断闸保证（200K 字符 / 5000 行）。

export function DiffView({
  type,
  content,
  truncated = false,
}: {
  type: "new" | "diff" | "binary"
  content: string
  truncated?: boolean
}) {
  if (type === "binary") {
    return (
      <p className="p-3.5 text-xs text-[hsl(var(--muted-foreground))]">
        二进制文件，不支持查看改动。
      </p>
    )
  }

  const truncatedNotice = truncated ? (
    <p className="border-t border-amber-500/25 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-700 dark:text-amber-400">
      改动内容过大，仅显示开头部分。
    </p>
  ) : null

  if (type === "new") {
    return (
      <div className="flex h-full flex-col">
        <pre className="min-h-0 flex-1 overflow-auto font-mono text-xs leading-5">
          {content.split("\n").map((line, i) => (
            <div key={i} className="flex">
              <span className="inline-block w-10 shrink-0 select-none pr-2 text-right text-emerald-600/60">
                {i + 1}
              </span>
              <span className="flex-1 whitespace-pre bg-emerald-500/10 px-2 text-emerald-800 dark:text-emerald-300">
                {line}
              </span>
            </div>
          ))}
        </pre>
        {truncatedNotice}
      </div>
    )
  }

  const lines = content.split("\n")
  return (
    <div className="flex h-full flex-col">
      <pre className="min-h-0 flex-1 overflow-auto font-mono text-xs leading-5">
        {lines.map((line, i) => {
          let bg = ""
          let fg = "text-[hsl(var(--foreground))]"
          let numColor = "text-[hsl(var(--muted-foreground))]/50"
          if (line.startsWith("+++") || line.startsWith("---")) {
            bg = "bg-[hsl(var(--muted))]/70"
            fg = "text-[hsl(var(--foreground))] font-semibold"
          } else if (line.startsWith("@@")) {
            bg = "bg-blue-500/10"
            fg = "text-blue-700 dark:text-blue-400"
            numColor = "text-blue-500/50"
          } else if (line.startsWith("+")) {
            bg = "bg-emerald-500/15"
            fg = "text-emerald-800 dark:text-emerald-300"
            numColor = "text-emerald-600/60"
          } else if (line.startsWith("-")) {
            bg = "bg-red-500/15"
            fg = "text-red-800 dark:text-red-300"
            numColor = "text-red-600/60"
          }
          return (
            <div key={i} className={`flex ${bg}`}>
              <span
                className={`inline-block w-10 shrink-0 select-none pr-2 text-right ${numColor}`}
              >
                {i + 1}
              </span>
              <span className={`flex-1 whitespace-pre px-2 ${fg}`}>{line}</span>
            </div>
          )
        })}
      </pre>
      {truncatedNotice}
    </div>
  )
}

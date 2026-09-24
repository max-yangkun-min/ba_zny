import { CalendarClock } from "lucide-react"

// 软件工厂首页各区块的加载骨架：数据回来之前不能渲染成「还没有项目 / 模板」空态。

export function FactoryRecentProjectsLoading() {
  return (
    <div
      aria-label="正在加载最近项目"
      aria-busy="true"
      className="-mx-1 flex gap-3 overflow-hidden px-1 pb-2 animate-pulse"
    >
      {Array.from({ length: 3 }).map((_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className="min-h-[132px] w-[292px] shrink-0 rounded-[12px] border border-border bg-card p-4"
        >
          <div className="flex items-start justify-between">
            <div className="h-9 w-9 rounded-[8px] bg-muted" />
            <div className="h-3 w-14 rounded bg-muted/70" />
          </div>
          <div className={`mt-3 h-3.5 rounded bg-muted ${index === 1 ? "w-2/3" : "w-4/5"}`} />
          <div className="mt-2 h-3 w-24 rounded bg-muted/70" />
        </div>
      ))}
    </div>
  )
}

export function FactoryTemplatesLoading() {
  return (
    <div
      aria-label="正在加载模板中心"
      aria-busy="true"
      className="grid grid-cols-1 gap-[18px] animate-pulse md:grid-cols-2 lg:grid-cols-3"
    >
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="overflow-hidden rounded-[14px] border border-border bg-card">
          <div className="aspect-[16/9] bg-muted" />
          <div className="border-t border-border p-4">
            <div className="flex items-center justify-between gap-3">
              <div className={`h-4 rounded bg-muted ${index % 2 === 0 ? "w-28" : "w-36"}`} />
              <div className="h-5 w-12 rounded-full bg-muted/70" />
            </div>
            <div className="mt-3 h-3.5 rounded bg-muted/70" />
            <div className="mt-2 h-3.5 w-3/4 rounded bg-muted/70" />
            <div className="mt-4 flex gap-2">
              <div className="h-5 w-16 rounded-full bg-muted" />
              <div className="h-5 w-20 rounded-full bg-muted" />
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

export function FactoryTemplateDetailLoading() {
  return (
    <section
      aria-label="正在加载模板详情"
      aria-busy="true"
      className="min-h-full bg-background px-5 pb-16 pt-8 animate-pulse sm:px-8"
    >
      <div className="mx-auto max-w-[1120px]" aria-hidden="true">
        <div className="h-4 w-24 rounded bg-muted" />
        <div className="mt-8 grid gap-8 lg:grid-cols-[1.4fr_1fr]">
          <div className="aspect-[16/10] rounded-[12px] bg-muted" />
          <div className="space-y-4 pt-2">
            <div className="h-6 w-20 rounded-full bg-muted" />
            <div className="h-8 w-4/5 rounded bg-muted" />
            <div className="h-4 rounded bg-muted/70" />
            <div className="h-4 w-3/4 rounded bg-muted/70" />
            <div className="mt-8 h-11 w-full rounded-[12px] bg-muted" />
          </div>
        </div>
        <div className="mt-10 grid gap-5 md:grid-cols-2">
          <div className="h-40 rounded-[12px] border border-border bg-card" />
          <div className="h-40 rounded-[12px] border border-border bg-card" />
        </div>
      </div>
    </section>
  )
}

export function ProjectGridLoading() {
  return (
    <div aria-label="正在加载项目列表" aria-busy="true" className="grid grid-cols-1 gap-4 animate-pulse lg:grid-cols-2 2xl:grid-cols-3">
      {Array.from({ length: 6 }).map((_, index) => (
        <div key={index} className="min-h-[180px] rounded-[12px] border border-border bg-card p-5">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-[8px] bg-muted" />
            <div className="space-y-2">
              <div className="h-4 w-28 rounded bg-muted" />
              <div className="h-3 w-36 rounded bg-muted/70" />
            </div>
          </div>
          <div className="mt-5 space-y-2">
            <div className="h-3.5 rounded bg-muted/70" />
            <div className="h-3.5 w-2/3 rounded bg-muted/70" />
          </div>
          <div className="mt-6 flex items-center justify-between border-t border-border pt-3">
            <CalendarClock size={14} className="text-muted-foreground/40" />
            <div className="h-3 w-16 rounded bg-muted/70" />
          </div>
        </div>
      ))}
    </div>
  )
}

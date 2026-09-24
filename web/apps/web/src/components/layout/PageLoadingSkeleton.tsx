import { useIsInShell } from "./shell-context"

/**
 * 页面级加载骨架。渲染在左侧栏外壳的主区里时（外壳常驻，侧栏已经在了）只画主区；
 * 外壳之外（首次进入、非外壳页）画整页，含一份侧栏占位。
 */
export function PageLoadingSkeleton({ label }: { label: string }) {
  const inShell = useIsInShell()
  if (inShell) {
    return (
      <div aria-label={label} className="flex h-full min-w-0 flex-col bg-background text-foreground">
        <output className="sr-only" aria-live="polite">{label}</output>
        <MainSkeleton />
      </div>
    )
  }
  return (
    <div
      aria-label={label}
      className="flex h-screen w-full overflow-hidden bg-background text-foreground"
    >
      <output className="sr-only" aria-live="polite">{label}</output>
      <aside
        aria-hidden="true"
        className="hidden h-full w-[18%] min-w-[190px] max-w-[360px] border-r border-sidebar-border bg-sidebar-bg p-4 md:block"
      >
        <div className="h-7 w-28 animate-pulse rounded-md bg-sidebar-item-active" />
        <div className="mt-8 h-9 animate-pulse rounded-lg bg-sidebar-item-active" />
        <div className="mt-5 space-y-3">
          <div className="h-4 w-3/4 animate-pulse rounded bg-sidebar-item-active" />
          <div className="h-4 w-2/3 animate-pulse rounded bg-sidebar-item-active" />
          <div className="h-4 w-4/5 animate-pulse rounded bg-sidebar-item-active" />
        </div>
      </aside>
      <MainSkeleton />
    </div>
  )
}

function MainSkeleton() {
  return (
    <main aria-hidden="true" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="h-[52px] shrink-0 border-b border-border bg-header-bg" />
      <div className="flex flex-1 items-center justify-center px-6 py-8">
        <div className="w-full max-w-3xl animate-pulse">
          <div className="mx-auto h-8 w-52 rounded-lg bg-muted" />
          <div className="mx-auto mt-3 h-4 w-72 max-w-full rounded bg-muted" />
          <div className="mt-10 h-28 rounded-2xl border border-border bg-card" />
        </div>
      </div>
    </main>
  )
}

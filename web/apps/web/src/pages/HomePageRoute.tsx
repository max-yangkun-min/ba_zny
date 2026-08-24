import { lazy, Suspense, type ReactNode } from "react"

const HomePage = lazy(async () => ({
  default: (await import("./HomePage")).HomePage,
}))

export function HomePageRoute() {
  return (
    <HomePageLoadingBoundary>
      <HomePage />
    </HomePageLoadingBoundary>
  )
}

export function HomePageLoadingBoundary({ children }: { children: ReactNode }) {
  return <Suspense fallback={<HomePageLoading />}>{children}</Suspense>
}

function HomePageLoading() {
  return (
    <div
      aria-label="正在准备新对话"
      className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
    >
      <aside className="hidden h-full w-[18%] min-w-[190px] max-w-[360px] border-r border-sidebar-border bg-sidebar-bg p-4 md:block">
        <div className="h-7 w-28 rounded-md bg-sidebar-item-active" />
        <div className="mt-8 h-9 rounded-lg bg-sidebar-item-active" />
        <div className="mt-5 space-y-3">
          <div className="h-4 w-3/4 rounded bg-sidebar-item-active" />
          <div className="h-4 w-2/3 rounded bg-sidebar-item-active" />
          <div className="h-4 w-4/5 rounded bg-sidebar-item-active" />
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 items-center justify-center px-6 py-8">
        <div className="w-full max-w-3xl">
          <div className="mx-auto h-8 w-52 rounded-lg bg-[hsl(var(--muted))]" />
          <div className="mx-auto mt-3 h-4 w-72 max-w-full rounded bg-[hsl(var(--muted))]" />
          <div className="mt-10 h-28 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]" />
        </div>
      </main>
    </div>
  )
}

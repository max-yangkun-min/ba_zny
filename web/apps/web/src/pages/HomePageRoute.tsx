import { lazy, Suspense, type ReactNode } from "react"
import { PageLoadingSkeleton } from "../components/layout/PageLoadingSkeleton"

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
  return <Suspense fallback={<PageLoadingSkeleton label="正在准备新对话" />}>{children}</Suspense>
}

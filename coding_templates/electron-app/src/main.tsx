import { StrictMode, Suspense, lazy } from "react"
import { createRoot } from "react-dom/client"
import { AppCrashBoundary } from "./components/common/AppCrashBoundary.tsx"
import { StartupCrashGate } from "./components/common/StartupCrashGate.tsx"
import { installPageSelectionBridge } from "./lib/page-selection-bridge"
import "./index.css"

const App = lazy(() => import("./App.tsx"))
installPageSelectionBridge()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StartupCrashGate>
      <AppCrashBoundary>
        <Suspense fallback={<div className="min-h-screen bg-background" />}>
          <App />
        </Suspense>
      </AppCrashBoundary>
    </StartupCrashGate>
  </StrictMode>,
)

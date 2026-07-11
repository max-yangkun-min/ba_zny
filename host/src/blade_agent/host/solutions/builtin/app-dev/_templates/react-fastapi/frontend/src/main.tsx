import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { AppCrashBoundary, GlobalErrorDialog, StartupCrashGate } from './components/common'
import { installFetchGuard } from './lib/fetch-guard'
import { installPageSelectionBridge } from './lib/page-selection-bridge'
import './index.css'

const App = lazy(() => import('./App'))
installFetchGuard()
installPageSelectionBridge()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StartupCrashGate>
      <AppCrashBoundary>
        <Suspense fallback={<div className="min-h-screen bg-background" />}>
          <App />
        </Suspense>
        <GlobalErrorDialog />
      </AppCrashBoundary>
    </StartupCrashGate>
  </StrictMode>,
)

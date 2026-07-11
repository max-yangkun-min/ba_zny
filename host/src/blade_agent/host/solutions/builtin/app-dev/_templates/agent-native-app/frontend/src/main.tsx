import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { AppCrashBoundary, GlobalErrorDialog, StartupCrashGate } from './components/common'
import { installPageSelectionBridge } from './lib/page-selection-bridge'
import '@blade-hq/agent-kit/style.css'
import './index.css'

const App = lazy(() => import('./App'))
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

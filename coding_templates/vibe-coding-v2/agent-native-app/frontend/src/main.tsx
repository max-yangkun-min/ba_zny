import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { AppCrashBoundary, GlobalErrorDialog, StartupCrashGate } from './components/common'
import '@blade-hq/agent-kit/style.css'
import './index.css'

const App = lazy(() => import('./App'))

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

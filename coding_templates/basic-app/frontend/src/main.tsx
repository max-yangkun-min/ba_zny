import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { AppCrashBoundary } from './components/common/AppCrashBoundary'
import { StartupCrashGate } from './components/common/StartupCrashGate'
import './index.css'

const App = lazy(() => import('./App'))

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

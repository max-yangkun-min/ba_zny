export const GLOBAL_ERROR_EVENT = 'app:global-error'

export interface GlobalErrorDetail {
  message: string
  source?: string
  status?: number
}

const DUPLICATE_WINDOW_MS = 600
let lastFingerprint = ''
let lastEmitAt = 0

function shouldSuppressDuplicate(detail: GlobalErrorDetail): boolean {
  const now = Date.now()
  const fingerprint = `${detail.source ?? ''}|${detail.status ?? ''}|${detail.message}`
  if (fingerprint === lastFingerprint && now - lastEmitAt <= DUPLICATE_WINDOW_MS) {
    return true
  }
  lastFingerprint = fingerprint
  lastEmitAt = now
  return false
}

export function emitGlobalError(detail: GlobalErrorDetail): void {
  if (shouldSuppressDuplicate(detail)) return
  window.dispatchEvent(new CustomEvent<GlobalErrorDetail>(GLOBAL_ERROR_EVENT, { detail }))
}

export const GLOBAL_ERROR_EVENT = 'app:global-error'

export interface GlobalErrorDetail {
  message: string
  source?: string
  status?: number
}

export function emitGlobalError(detail: GlobalErrorDetail): void {
  window.dispatchEvent(new CustomEvent<GlobalErrorDetail>(GLOBAL_ERROR_EVENT, { detail }))
}

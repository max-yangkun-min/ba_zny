import { emitGlobalError } from '@/lib/global-error'
import { REQUEST_WRAPPER_HEADER, REQUEST_WRAPPER_VALUE } from '@/lib/fetch-guard'

interface RequestErrorConfig {
  enableGlobalError?: boolean
  source?: string
}

function normalizeDetail(detail: unknown): string | null {
  if (!detail) return null

  if (typeof detail === 'string') {
    return detail
  }

  if (Array.isArray(detail)) {
    const lines = detail
      .map((item) => {
        if (!item || typeof item !== 'object') return null
        const record = item as Record<string, unknown>
        const loc = Array.isArray(record.loc) ? record.loc.join('.') : ''
        const msg = typeof record.msg === 'string' ? record.msg : ''
        if (!loc && !msg) return null
        return loc ? `${loc}: ${msg}` : msg
      })
      .filter(Boolean)

    if (lines.length > 0) {
      return lines.join('\n')
    }
  }

  if (typeof detail === 'object') {
    try {
      return JSON.stringify(detail)
    } catch {
      return null
    }
  }

  return null
}

function extractServerErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>

  const message = typeof data.message === 'string' ? data.message : null
  const traceback = typeof data.traceback === 'string' ? data.traceback : null
  const detail = normalizeDetail(data.detail)

  if (message && traceback) {
    return `${message}\n\n${traceback}`
  }
  if (message) {
    return message
  }
  if (detail) {
    return detail
  }
  return null
}

function shouldEmitGlobalError(status: number): boolean {
  return status >= 400
}

export async function requestJson<T>(
  url: string,
  options?: RequestInit,
  config?: RequestErrorConfig,
): Promise<T> {
  const headers = new Headers(options?.headers)
  headers.set(REQUEST_WRAPPER_HEADER, REQUEST_WRAPPER_VALUE)

  const response = await fetch(url, {
    ...options,
    headers,
  })

  if (!response.ok) {
    let serverMessage: string | null = null
    try {
      const payload = (await response.json()) as unknown
      serverMessage = extractServerErrorMessage(payload)
    } catch {
      serverMessage = null
    }

    if ((config?.enableGlobalError ?? true) && shouldEmitGlobalError(response.status)) {
      emitGlobalError({
        message: serverMessage ?? `HTTP error! status: ${response.status}`,
        source: config?.source ?? `${options?.method ?? 'GET'} ${url}`,
        status: response.status,
      })
    }

    throw new Error(serverMessage ?? `HTTP error! status: ${response.status}`)
  }

  return (await response.json()) as T
}

export async function requestText(
  url: string,
  options?: RequestInit,
  config?: RequestErrorConfig,
): Promise<string> {
  const headers = new Headers(options?.headers)
  headers.set(REQUEST_WRAPPER_HEADER, REQUEST_WRAPPER_VALUE)

  const response = await fetch(url, {
    ...options,
    headers,
  })

  if (!response.ok) {
    if ((config?.enableGlobalError ?? true) && shouldEmitGlobalError(response.status)) {
      emitGlobalError({
        message: `HTTP error! status: ${response.status}`,
        source: config?.source ?? `${options?.method ?? 'GET'} ${url}`,
        status: response.status,
      })
    }

    throw new Error(`HTTP error! status: ${response.status}`)
  }

  return response.text()
}

export async function requestForm<T>(
  url: string,
  formData: FormData,
  options?: Omit<RequestInit, 'body' | 'headers'> & { headers?: HeadersInit },
  config?: RequestErrorConfig,
): Promise<T> {
  const requestOptions: RequestInit = {
    method: options?.method ?? 'POST',
    ...options,
    headers: options?.headers,
    body: formData,
  }

  return requestJson<T>(url, requestOptions, config)
}

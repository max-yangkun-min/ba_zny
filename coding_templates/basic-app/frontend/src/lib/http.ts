import { emitGlobalError } from '@/lib/global-error'

interface RequestErrorConfig {
  enableGlobalError?: boolean
  source?: string
}

function extractServerErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>
  const message = typeof data.message === 'string' ? data.message : null
  const traceback = typeof data.traceback === 'string' ? data.traceback : null

  if (message && traceback) {
    return `${message}\n\n${traceback}`
  }
  if (message) {
    return message
  }
  return null
}

function shouldEmitGlobalError(status: number): boolean {
  return status === 422 || status >= 500
}

export async function requestJson<T>(
  url: string,
  options?: RequestInit,
  config?: RequestErrorConfig,
): Promise<T> {
  const response = await fetch(url, options)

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

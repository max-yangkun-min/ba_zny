import { emitGlobalError } from '@/lib/global-error'

const FETCH_GUARD_FLAG = '__blade_fetch_guard_installed__'
const REQUEST_WRAPPER_HEADER = 'x-blade-request-wrapper'
const REQUEST_WRAPPER_VALUE = 'requestJson'
const NATIVE_FETCH_NOTE = '检测到直接使用原生 fetch。请改用 requestJson/requestForm 统一处理错误。'
const BACKEND_LOG_NOTE =
  '若后端服务未正常启动或代理异常，请到 backend/logs 查看当天错误日志（如 server-YYYYMMDD.log）。'

type FetchInput = Parameters<typeof fetch>[0]
type FetchInit = Parameters<typeof fetch>[1]

declare global {
  interface Window {
    __blade_fetch_guard_installed__?: boolean
  }
}

function readHeaderValue(headers?: HeadersInit): string {
  if (!headers) return ''
  if (headers instanceof Headers) {
    return headers.get(REQUEST_WRAPPER_HEADER) ?? ''
  }
  if (Array.isArray(headers)) {
    const item = headers.find(([key]) => key.toLowerCase() === REQUEST_WRAPPER_HEADER)
    return item?.[1] ?? ''
  }
  const record = headers as Record<string, string>
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === REQUEST_WRAPPER_HEADER) {
      return value
    }
  }
  return ''
}

const SDK_PATH_PREFIXES = ['/api/sessions', '/api/auth', '/api/skills', '/api/models', '/api/solutions', '/socket.io']

function isSDKRequest(input: FetchInput): boolean {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input instanceof Request ? input.url : ''
  return SDK_PATH_PREFIXES.some((p) => url.includes(p))
}

function isManagedByRequestJson(input: FetchInput, init?: FetchInit): boolean {
  if (isSDKRequest(input)) return true
  if (readHeaderValue(init?.headers) === REQUEST_WRAPPER_VALUE) return true
  if (input instanceof Request) {
    return (input.headers.get(REQUEST_WRAPPER_HEADER) ?? '') === REQUEST_WRAPPER_VALUE
  }
  return false
}

function requestSource(input: FetchInput, init?: FetchInit): string {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  return `${method} ${url}`
}

export function installFetchGuard(): void {
  if (window[FETCH_GUARD_FLAG]) return
  window[FETCH_GUARD_FLAG] = true

  const originalFetch = window.fetch.bind(window)

  window.fetch = async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const managedByRequestJson = isManagedByRequestJson(input, init)

    try {
      const response = await originalFetch(input, init)

      if (!managedByRequestJson && !response.ok) {
        const backendHint = response.status >= 500 ? `\n\n${BACKEND_LOG_NOTE}` : ''
        emitGlobalError({
          message: `HTTP error! status: ${response.status}\n\n${NATIVE_FETCH_NOTE}${backendHint}`,
          source: requestSource(input, init),
          status: response.status,
        })
      }

      return response
    } catch (error) {
      if (!managedByRequestJson) {
        const message = error instanceof Error ? error.message : '请求失败'
        emitGlobalError({
          message: `${message}\n\n${NATIVE_FETCH_NOTE}\n\n${BACKEND_LOG_NOTE}`,
          source: requestSource(input, init),
        })
      }
      throw error
    }
  }
}

export { REQUEST_WRAPPER_HEADER, REQUEST_WRAPPER_VALUE }

import { isBrowserDisabledError } from "./browser-capability"

const DOCS_URL = "https://blade-hq.github.io/public-skills/"

export class BladeApiError extends Error {
  readonly response: Response
  readonly status: number
  readonly statusText: string

  constructor(response: Response, message?: string) {
    super(message ?? `请求失败（${response.status} ${response.statusText}）`)
    this.name = "BladeApiError"
    this.response = response
    this.status = response.status
    this.statusText = response.statusText
  }
}

/**
 * 从 API 错误响应中提取用户可读的文案，保留原响应供调用方检查。
 * 失败时返回 undefined，调用方会回退到默认提示。
 */
export async function extractErrorDetail(
  response: Response,
  { allowUnlabelledJson = false } = {},
): Promise<string | undefined> {
  try {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? ""
    const body = (await response.clone().text()).trim()
    if (!body) return undefined
    if (contentType.includes("text/html") || /^<(?:!doctype\s+html|html[\s>])/i.test(body)) {
      return `服务返回异常页面（HTTP ${response.status}），请稍后重试`
    }
    if (!contentType.includes("json") && !(allowUnlabelledJson && body.startsWith("{"))) {
      return body
    }
    const data = JSON.parse(body) as {
      detail?: string | { user_message?: unknown; message?: unknown } | { msg?: unknown }[]
      error?: string | { message?: unknown }
      message?: unknown
    } | null
    const detail = data?.detail
    const error = data?.error
    return [
      typeof detail === "string" ? detail : undefined,
      Array.isArray(detail) ? detail[0]?.msg : typeof detail === "object" ? detail?.user_message : undefined,
      !Array.isArray(detail) && typeof detail === "object" ? detail?.message : undefined,
      typeof error === "string" ? error : error?.message,
      data?.message,
    ].find((value): value is string => typeof value === "string" && Boolean(value.trim()))
  } catch {
    return undefined
  }
}

/** 401/403 补充"怎么办"的指引，避免初级开发者对着裸状态码发呆。 */
export function decorateAuthError(error: unknown): unknown {
  if (!(error instanceof BladeApiError)) return error
  if (isBrowserDisabledError(error)) return error
  if (error.status === 401) {
    error.message =
      `${error.message}（未登录或凭证已失效。浏览器场景调用 client.auth.login() 弹窗登录，` +
      `自动化场景在 new BladeClient({ token }) 传入 PAT。接入指南：${DOCS_URL}）`
  } else if (error.status === 403) {
    error.message = `${error.message}（当前账号无权访问该资源。接入指南：${DOCS_URL}）`
  }
  return error
}

export type HttpMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT" | (string & {})

export interface BladeFetchInit {
  body?: BodyInit | null
  credentials?: RequestCredentials
  expectOk?: boolean
  refreshOn401?: boolean
  redirect?: RequestRedirect
  headers?: HeadersInit
  signal?: AbortSignal | null
}

/**
 * 按客户端规则把后端路径拼成绝对 URL：`baseUrl` 自带路径前缀时保留前缀，
 * 路径里的前导 `/` 只表示"从后端根开始"，不会被解释成站点根目录。
 *
 * 单独放在传输层，是为了让不走 `fetch()` 鉴权通道的资源（例如匿名的站点统计）
 * 落到同一个后端地址上，不必各自再写一份 URL 规则。
 */
export function buildBackendUrl(baseUrl: string, path: string): URL {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
  return new URL(path.startsWith("/") ? path.slice(1) : path, base)
}

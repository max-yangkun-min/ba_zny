export class BladeApiError extends Error {
  readonly response: Response
  readonly status: number
  readonly statusText: string

  constructor(response: Response, message?: string) {
    super(message ?? `Blade API request failed with ${response.status} ${response.statusText}`)
    this.name = "BladeApiError"
    this.response = response
    this.status = response.status
    this.statusText = response.statusText
  }
}

export type HttpMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT" | (string & {})

export interface BladeFetchInit {
  body?: BodyInit | null
  credentials?: RequestCredentials
  expectOk?: boolean
  headers?: HeadersInit
  signal?: AbortSignal | null
}

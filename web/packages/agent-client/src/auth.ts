export interface AuthOptions {
  token?: string | (() => string | null | undefined)
}

export function buildSocketAuth(options: AuthOptions): { token: string } | undefined {
  const token = resolveAuthToken(options)
  return token ? { token } : undefined
}

export function resolveAuthToken(options: AuthOptions): string | null {
  const token = typeof options.token === "function" ? options.token() : options.token
  return token ? token : null
}

/** 本机地址（沙盒里的服务在浏览器看来是 localhost）。 */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"])

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(rawUrl).hostname)
  } catch {
    return false
  }
}

/** Blade OS 部署的应用端口段：这些端口在沙盒里要经 host.docker.internal 访问宿主。 */
const BLADE_OS_DEPLOY_PORT_START = 25001
const BLADE_OS_DEPLOY_PORT_END = 27000

export function rewriteForSandboxBrowser(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    const port = Number(url.port)
    if (LOOPBACK_HOSTS.has(url.hostname) && port >= BLADE_OS_DEPLOY_PORT_START && port <= BLADE_OS_DEPLOY_PORT_END) {
      url.hostname = "host.docker.internal"
    }
    return url.toString()
  } catch {
    return rawUrl
  }
}

/** 在会话的沙盒浏览器里新开一个标签打开本机地址（沙盒里的服务只有沙盒浏览器访问得到）。 */
export async function openInSessionSandboxBrowser(
  client: { json: (method: "POST", path: string, body: unknown) => Promise<unknown> },
  sessionId: string,
  url: string,
): Promise<void> {
  await client.json("POST", `/api/sessions/${encodeURIComponent(sessionId)}/browser/tabs`, {
    url: rewriteForSandboxBrowser(url),
  })
}

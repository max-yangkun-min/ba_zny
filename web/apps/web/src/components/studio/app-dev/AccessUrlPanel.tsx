import { apiFetch, copyToClipboard, sessionsApi } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { CheckCircle2, Copy, ExternalLink, Loader2, RadioTower, XCircle } from "lucide-react"
import { toast } from "sonner"

interface AccessUrlPanelProps {
  sessionId: string
}

const PORT_PROBE_INTERVAL_MS = 20_000
const PORT_PROBE_TIMEOUT_MS = 3_000

interface BrowserProbeResult {
  portOpen: boolean
  serviceOk: boolean | null
  statusCode: number | null
  statusVisible: boolean
}

interface PortStatus {
  port: number
  state: "assigned" | "available" | "occupied" | "unregistered_listener"
  listening: boolean
  service?: string
  preview_url?: string
}

interface PortInventory {
  ports: PortStatus[]
}

function accessUrl(hostPort: number): string {
  const raw = window.location.hostname || "localhost"
  const hostname = raw === "localhost" ? "127.0.0.1" : raw
  return `http://${hostname}:${hostPort}`
}

function registeredAccessUrl(url: string): string {
  return url.replace("{HOST}", window.location.hostname || "localhost")
}

async function probePortFromBrowser(url: string): Promise<BrowserProbeResult> {
  const targetUrl = `${url.replace(/\/$/, "")}/`
  const readableStatus = await probeReadableStatus(targetUrl)
  if (readableStatus !== null) {
    return {
      portOpen: true,
      serviceOk: readableStatus === 200,
      statusCode: readableStatus,
      statusVisible: true,
    }
  }

  try {
    await fetchHeadersOnly(targetUrl, { method: "GET", mode: "no-cors" })
    return {
      portOpen: true,
      serviceOk: null,
      statusCode: null,
      statusVisible: false,
    }
  } catch {
    return {
      portOpen: false,
      serviceOk: null,
      statusCode: null,
      statusVisible: false,
    }
  }
}

async function probeReadableStatus(url: string): Promise<number | null> {
  let headStatus: number | null = null
  try {
    const response = await fetchHeadersOnly(url, { method: "HEAD", mode: "cors" })
    if (response.status === 200) return response.status
    headStatus = response.status
  } catch {
    // Some dev servers reject HEAD or do not expose CORS headers.
  }

  try {
    const response = await fetchHeadersOnly(url, { method: "GET", mode: "cors" })
    return response.status
  } catch {
    return headStatus
  }
}

async function fetchHeadersOnly(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), PORT_PROBE_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      ...init,
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    })
    controller.abort()
    return response
  } finally {
    window.clearTimeout(timeout)
  }
}

export function AccessUrlPanel({ sessionId }: AccessUrlPanelProps) {
  const { data: session, isLoading } = useQuery({
    queryKey: ["app-dev-access-urls", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSession(sessionId, { signal }),
    refetchInterval: 20_000,
  })
  const { data: portInventory } = useQuery({
    queryKey: ["app-dev-port-inventory", sessionId],
    queryFn: () => apiFetch<PortInventory>(`/api/sessions/${sessionId}/ports`),
    enabled: Boolean(session && session.viewer_role !== "viewer"),
    refetchInterval: 20_000,
  })
  const assignedPorts = portInventory?.ports.filter((port) => port.state === "assigned") ?? []
  const registeredUrl = session?.preview_url?.trim()
  const previewUrl = registeredUrl ? registeredAccessUrl(registeredUrl) : null

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="mr-2 animate-spin" />
        加载访问地址中...
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto bg-[hsl(var(--background))] p-4">
      <div className="mx-auto max-w-2xl">
        <div className="mb-4">
          <h2 className="text-sm font-semibold text-[hsl(var(--foreground))]">应用预览</h2>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            应用启动后，优先打开主入口预览页面。
          </p>
        </div>
        {!previewUrl ? (
          <div className="rounded-lg border border-dashed border-[hsl(var(--border))] p-5 text-sm text-[hsl(var(--muted-foreground))]">
            应用启动并检查通过后，智能体会在这里登记实际访问地址。
          </div>
        ) : (
          <div className="space-y-3">
            <AccessUrlCard
              label="主入口"
              url={previewUrl}
              description="智能体已确认并登记的当前应用入口。"
              emphasized
            />
            {assignedPorts.length > 0 ? (
              <details className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
                <summary className="cursor-pointer px-3 py-3 text-sm font-medium text-[hsl(var(--foreground))]">
                  当前应用服务
                  <span className="ml-2 text-xs font-normal text-[hsl(var(--muted-foreground))]">
                    {assignedPorts.length} 个
                  </span>
                </summary>
                <div className="border-t border-[hsl(var(--border))] px-3 py-3">
                  <p className="mb-3 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                    这里只展示已分配给当前应用的服务，不会混入其他项目。
                  </p>
                  <div className="space-y-2">
                    {assignedPorts.map((port) => (
                      <AccessUrlCard
                        key={port.port}
                        label={port.service || `端口 ${port.port}`}
                        url={
                          port.preview_url
                            ? registeredAccessUrl(port.preview_url)
                            : accessUrl(port.port)
                        }
                        description={port.listening ? "运行中" : "当前未启动"}
                      />
                    ))}
                  </div>
                </div>
              </details>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}

function AccessUrlCard({
  label,
  url,
  description,
  emphasized = false,
}: {
  label: string
  url: string
  description?: string
  emphasized?: boolean
}) {
  const probeQuery = useQuery({
    queryKey: ["app-dev-port-probe", url],
    queryFn: () => probePortFromBrowser(url),
    refetchInterval: PORT_PROBE_INTERVAL_MS,
    retry: false,
  })

  return (
    <div
      className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-3 ${
        emphasized
          ? "border-[hsl(var(--primary)/0.35)] bg-[hsl(var(--primary)/0.04)]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--background))]"
      }`}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[hsl(var(--muted-foreground))]">
          <span className="font-medium">{label}</span>
          <PortStatusBadge
            isLoading={probeQuery.isLoading}
            isError={probeQuery.isError}
            portOpen={probeQuery.data?.portOpen}
            serviceOk={probeQuery.data?.serviceOk ?? null}
            statusCode={probeQuery.data?.statusCode ?? null}
            statusVisible={probeQuery.data?.statusVisible ?? false}
          />
        </div>
        {description ? (
          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{description}</div>
        ) : null}
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="mt-1 block truncate text-sm font-medium text-[hsl(var(--primary))] hover:underline"
        >
          {url}
        </a>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="复制地址"
          onClick={async () => {
            const ok = await copyToClipboard(url)
            if (ok) toast.success("已复制预览地址")
            else toast.error("复制失败，请手动复制")
          }}
        >
          <Copy size={15} />
        </button>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="rounded-md p-2 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
          title="打开地址"
        >
          <ExternalLink size={15} />
        </a>
      </div>
    </div>
  )
}

function PortStatusBadge({
  isLoading,
  isError,
  portOpen,
  serviceOk,
  statusCode,
  statusVisible,
}: {
  isLoading: boolean
  isError: boolean
  portOpen: boolean | undefined
  serviceOk: boolean | null
  statusCode: number | null
  statusVisible: boolean
}) {
  if (isLoading) {
    return (
      <span className="inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
        <Loader2 size={12} className="animate-spin" />
        检测中
      </span>
    )
  }
  if (isError) {
    return (
      <span className="inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
        <RadioTower size={12} />
        检测失败
      </span>
    )
  }
  return (
    <>
      <span
        className={
          portOpen
            ? "inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400"
            : "inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]"
        }
      >
        {portOpen ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
        {portOpen ? "端口开启" : "端口未开"}
      </span>
      <span
        className={
          serviceOk
            ? "inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400"
            : "inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))]"
        }
      >
        {serviceOk ? <CheckCircle2 size={12} /> : <RadioTower size={12} />}
        {serviceStatusLabel(serviceOk, statusCode, statusVisible)}
      </span>
    </>
  )
}

function serviceStatusLabel(
  serviceOk: boolean | null,
  statusCode: number | null,
  statusVisible: boolean,
): string {
  if (serviceOk) return "服务 200"
  if (statusVisible && statusCode !== null) return `服务非 200 (${statusCode})`
  return "服务未确认"
}

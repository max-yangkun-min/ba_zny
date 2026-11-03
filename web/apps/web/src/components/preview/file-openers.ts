import type { PreviewTarget } from "@/agent"
import type { PluginCatalogEntry, PluginFileOpener } from "@blade-hq/agent-client/internal"

export interface FileOpeningOption {
  key: string
  plugin: string
  pluginLabel: string
  opener: PluginFileOpener
}

export function fileExtension(path: string): string {
  const name = path.split("/").pop() ?? ""
  const dot = name.lastIndexOf(".")
  return dot < 0 ? "" : name.slice(dot).toLowerCase()
}

export function matchingFileOpeners(catalog: readonly PluginCatalogEntry[] | undefined, path: string): FileOpeningOption[] {
  const extension = fileExtension(path)
  if (!extension) return []
  return (catalog ?? []).filter((plugin) => plugin.installed).flatMap((plugin) =>
    (plugin.file_openers ?? []).filter((opener) => opener.extensions.includes(extension)).map((opener) => ({
      key: JSON.stringify([plugin.name, opener.id]),
      plugin: plugin.name,
      pluginLabel: plugin.display_name ?? plugin.name,
      opener,
    })),
  )
}

export interface SessionPreviewFile {
  sessionId: string
  path: string
}

/** File contents and download URLs are presentation data, never opener paths. */
export function resolveSessionPreviewFile(target: PreviewTarget | undefined, sessionId?: string): SessionPreviewFile | undefined {
  if (!target) return
  if (!["resource-file", "file", "markdown", "html", "image", "pdf", "docx", "excel", "ppt", "csv", "sqlite", "video", "audio", "download"].includes(target.type)) return
  const owner = target.bridgeSessionId ?? sessionId
  const path = target.type === "resource-file" ? target.content : target.key
  // Home-directory files and non-file artifacts are outside the session workspace contract.
  if (!owner || !path || path.startsWith("/") || path.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.split("/").includes("..")) return
  return { sessionId: owner, path }
}

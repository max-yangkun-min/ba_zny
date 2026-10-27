import { apiFetchResponse, getBaseUrl } from "@/agent"
import { PptPreview as Preview } from "@blade-hq/ui/previews/PptPreview"

const fetchFile = (url: string, init?: RequestInit) => apiFetchResponse(url.startsWith("http") ? url : `${getBaseUrl()}${url}`, init)

export function PptPreview(props: { fileUrl: string; sourceUrl?: string; title?: string; fileKey?: string; revision?: number }) {
  return <Preview {...props} fetchFile={fetchFile} />
}

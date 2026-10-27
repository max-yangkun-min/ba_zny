import { apiFetchResponse, getBaseUrl } from "@/agent"
import { PdfPreview as Preview } from "@blade-hq/ui/previews/PdfPreview"

const fetchFile = (url: string, init?: RequestInit) => apiFetchResponse(url.startsWith("http") ? url : `${getBaseUrl()}${url}`, init)

export function PdfPreview(props: { url: string; title?: string }) {
  return <Preview {...props} fetchFile={fetchFile} />
}

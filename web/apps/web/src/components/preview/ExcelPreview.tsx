import { apiFetchResponse, getBaseUrl } from "@/agent"
import { ExcelPreview as Preview } from "@blade-hq/ui/previews/ExcelPreview"

const fetchFile = (url: string, init?: RequestInit) => apiFetchResponse(url.startsWith("http") ? url : `${getBaseUrl()}${url}`, init)

export function ExcelPreview(props: { src: string; title?: string }) {
  return <Preview {...props} fetchFile={fetchFile} />
}

import { apiFetchResponse, getBaseUrl } from "@/agent"
import { DocxPreview as Preview } from "@blade-hq/ui/previews/DocxPreview"
import fontCss from "./document-fonts.css?raw"

const fonts = { directory: "/fonts/documents/", css: fontCss }
const fetchFile = (url: string, init?: RequestInit) => apiFetchResponse(url.startsWith("http") ? url : `${getBaseUrl()}${url}`, init)

export function DocxPreview(props: { src: string }) {
  return <Preview {...props} fetchFile={fetchFile} fonts={fonts} />
}

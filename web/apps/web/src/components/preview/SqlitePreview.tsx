import { apiFetch } from "@/agent"
import { SqlitePreview as Preview, type SqlitePayload } from "@blade-hq/ui/previews/SqlitePreview"

const load = (url: string) => apiFetch<SqlitePayload>(url)

export function SqlitePreview(props: { apiPath: string; downloadUrl?: string; title?: string }) {
  return <Preview {...props} load={load} />
}

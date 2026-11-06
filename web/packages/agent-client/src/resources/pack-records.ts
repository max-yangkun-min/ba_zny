import type { BladeClient } from "../blade-client"

export interface PackRecord {
  id: string
  data: Record<string, string | number | boolean>
  rev: number
  updated_at: string
}
export interface PackRecordQuery {
  filter?: Record<string, string | number | boolean>
  limit?: number
  offset?: number
}

export class PackRecordsResource {
  constructor(private readonly client: BladeClient) {}

  list(pack: string, collection: string, query: PackRecordQuery = {}, init?: RequestInit): Promise<{ items: PackRecord[] }> {
    const params = new URLSearchParams()
    if (query.filter) params.set("filter", JSON.stringify(query.filter))
    if (query.limit !== undefined) params.set("limit", String(query.limit))
    if (query.offset !== undefined) params.set("offset", String(query.offset))
    return this.client.jsonFromInit(`${this.path(pack, collection)}?${params}`, init)
  }

  upsert(pack: string, collection: string, data: PackRecord["data"], id?: string): Promise<PackRecord> {
    return this.client.json("POST", this.path(pack, collection), { id, data })
  }

  delete(pack: string, collection: string, id: string): Promise<{ deleted: boolean }> {
    return this.client.json("DELETE", `${this.path(pack, collection)}/${encodeURIComponent(id)}`)
  }

  /** Events are invalidations. Refresh the list on reconnect as well. */
  onChanged(pack: string, collection: string, listener: () => void): () => void {
    let socket = this.client.socket()
    const changed = (value: { pack: string; collection: string }) => {
      if (value.pack === pack && value.collection === collection) listener()
    }
    const bind = () => { socket.on("pack:records_changed", changed); socket.on("connect", listener) }
    const unbind = () => { socket.off("pack:records_changed", changed); socket.off("connect", listener) }
    bind()
    const off = this.client.onSocketReplaced(() => { unbind(); socket = this.client.socket(); bind(); listener() })
    return () => { off(); unbind() }
  }

  private path(pack: string, collection: string): string {
    return `/api/packs/${encodeURIComponent(pack)}/records/${encodeURIComponent(collection)}`
  }
}

import type { PackPageApiRequest, PackPageApiResponse, PackPageCompletionRequest } from "./pack-page-api"
import type { PackPageRecordDelete, PackPageRecordUpsert } from "./pack-page-bridge"
import type { ChatCompletion } from "./resources/llm"
import type { PackRecord, PackRecordQuery } from "./resources/pack-records"
import type { PackEvent, PackSessionStatus } from "./resources/profile"

type Method<Params, Result> = { params: Params; result: Result }
type EmptyParams = Record<string, never>
type SessionId = { session_id: string }
type Collection = { collection: string }
type HookResult = { configured: boolean; url: string; key?: string }

export interface PackPageMethods {
  "http.fetch": Method<{ method: string; url: string; query?: Record<string, string | number | boolean>; headers?: Record<string, string>; body?: unknown }, { status: number; headers: Record<string, string>; data: unknown }>

  "api.request": Method<PackPageApiRequest, PackPageApiResponse>
  "llm.complete": Method<PackPageCompletionRequest, ChatCompletion>
  "session.create": Method<{ tag?: string; title?: string; message?: string; request_id?: string }, SessionId>
  "session.send": Method<SessionId & { message: string; request_id?: string }, { accepted: true }>
  "session.status": Method<SessionId, PackSessionStatus>
  "session.open": Method<SessionId, SessionId>
  "session.openByTag": Method<{ tag: string }, SessionId>
  "nav.open": Method<{ target: string }, { opened: true }>
  "clipboard.copy": Method<{ text: string }, { copied: true }>
  "events.emit": Method<{ type: string; payload: unknown; dedupe_key: string }, PackEvent>
  "events.get": Method<{ id: string }, PackEvent>
  "hook.get": Method<EmptyParams, HookResult>
  "hook.rotate": Method<EmptyParams, HookResult>
  "records.list": Method<Collection & PackRecordQuery, { items: PackRecord[] }>
  "records.subscribe": Method<Collection, { subscribed: true }>
  "records.unsubscribe": Method<Collection, { subscribed: false }>
  "records.clearSimulated": Method<Collection, { deleted: number }>
  "records.upsert": Method<PackPageRecordUpsert, PackRecord>
  "records.delete": Method<PackPageRecordDelete, { deleted: boolean }>
}

export type PackPageRequest<M extends keyof PackPageMethods = keyof PackPageMethods> = {
  [K in M]: {
    type: "blade:pack:request"
    id: string
    method: K
    params: PackPageMethods[K]["params"]
  }
}[M]

export type PackPageResponse<M extends keyof PackPageMethods = keyof PackPageMethods> = {
  type: "blade:pack:response"
  id: string
} & ({ result: PackPageMethods[M]["result"]; error?: never } | { error: string; result?: never })

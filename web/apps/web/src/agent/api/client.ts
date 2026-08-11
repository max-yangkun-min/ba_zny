import type { BladeClient, BladeClientOptions } from "@blade-hq/agent-client"
import { getBootstrappedClient } from "../bootstrap"

export function getBaseUrl(): string {
  return getClient().options.baseUrl
}

export function getAuthedUrl(path: string): string {
  return getClient().buildAuthedUrl(path)
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return getClient().jsonFromInit<T>(path, init)
}

export async function apiFetchText(path: string, init?: RequestInit): Promise<string> {
  return getClient().textFromInit(path, init)
}

type ApiFetchResponseInit = RequestInit & { expectOk?: boolean }

export async function apiFetchResponse(
  path: string,
  init: ApiFetchResponseInit = {},
): Promise<Response> {
  const { expectOk, ...requestInit } = init
  const method = (requestInit.method ?? "GET").toUpperCase()
  return getClient().fetch(method, path, {
    body: requestInit.body,
    credentials: requestInit.credentials,
    headers: requestInit.headers,
    signal: requestInit.signal,
    expectOk,
  })
}

export function getClient(): BladeClient {
  return getBootstrappedClient()
}

export type { BladeClientOptions }

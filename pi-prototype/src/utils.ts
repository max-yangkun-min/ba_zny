export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function isString(value: unknown): value is string {
  return typeof value === "string"
}

export function readString(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) {
    return undefined
  }
  const value = record[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function readNumber(record: unknown, key: string): number | undefined {
  if (!isRecord(record)) {
    return undefined
  }
  const value = record[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function readBoolean(record: unknown, key: string): boolean | undefined {
  if (!isRecord(record)) {
    return undefined
  }
  const value = record[key]
  return typeof value === "boolean" ? value : undefined
}

export function readUnknown(record: unknown, key: string): unknown {
  return isRecord(record) ? record[key] : undefined
}

export function compactRecord<T extends Record<string, unknown>>(input: T): T {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  ) as T
}

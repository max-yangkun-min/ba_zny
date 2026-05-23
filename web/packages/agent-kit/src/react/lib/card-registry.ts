import type { ComponentType } from "react"

export interface Card {
  type: string
  title?: string
  payload?: Record<string, unknown>
  data?: unknown
  id?: string
}

export interface CardComponentProps {
  card: Card
  sendMessage?: (content: string) => Promise<void>
  sessionId?: string
}

export type CardComponent = ComponentType<CardComponentProps>

export class CardComponentRegistry {
  private readonly components: Map<string, CardComponent>

  constructor(initial?: Record<string, CardComponent> | Map<string, CardComponent>) {
    if (initial instanceof Map) {
      this.components = new Map(initial)
    } else if (initial) {
      this.components = new Map(Object.entries(initial))
    } else {
      this.components = new Map()
    }
  }

  register(type: string, component: CardComponent): void {
    this.components.set(type, component)
  }

  get(type: string): CardComponent | undefined {
    return this.components.get(type)
  }

  has(type: string): boolean {
    return this.components.has(type)
  }

  keys(): string[] {
    return Array.from(this.components.keys())
  }

  clear(): void {
    this.components.clear()
  }

  get size(): number {
    return this.components.size
  }
}

export const cardRegistry = new CardComponentRegistry()

export interface ParseResult<T> {
  ok: boolean
  value?: T
  error?: string
}

export const CardJSON = {
  safeParseJSON<T = unknown>(text: string): ParseResult<T> {
    try {
      const value = JSON.parse(text) as T
      return { ok: true, value }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Unknown parsing error",
      }
    }
  },

  toCardArray(value: unknown): Card[] | null {
    if (
      value &&
      typeof value === "object" &&
      "type" in (value as Record<string, unknown>) &&
      typeof (value as { type?: unknown }).type === "string"
    ) {
      return [value as Card]
    }

    if (Array.isArray(value)) {
      const cards = value.filter(
        (item): item is Card =>
          item &&
          typeof item === "object" &&
          "type" in (item as Record<string, unknown>) &&
          typeof (item as { type?: unknown }).type === "string",
      )
      return cards.length > 0 ? cards : null
    }

    return null
  },

  isCardsLanguage(lang?: string): boolean {
    return lang === "card+json"
  },
}

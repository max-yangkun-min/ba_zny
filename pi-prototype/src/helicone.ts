import { randomBytes } from "node:crypto"

import type { ExtensionFactory, Model } from "./pi-shim.js"
import { isRecord } from "./utils.js"

const BASE36_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789"

// --- Helicone proxy URLs ---

const HELICONE_OPENROUTER_PROXY = "https://openrouter.helicone.ai/api/v1"
const ORIGINAL_OPENROUTER_URL = "https://openrouter.ai/api/v1"

// --- Public API ---

export function generateSessionId(): string {
  const now = new Date()
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0")
  const dd = String(now.getUTCDate()).padStart(2, "0")
  const hh = String(now.getUTCHours()).padStart(2, "0")
  const min = String(now.getUTCMinutes()).padStart(2, "0")
  const bytes = randomBytes(4)
  const rand = Array.from(bytes, (b) => BASE36_CHARS[b % BASE36_CHARS.length]).join("")
  return `${mm}${dd}-${hh}${min}-${rand}`
}

/**
 * Configure a model object to route through Helicone proxy.
 * Sets baseUrl (if OpenRouter) and static Helicone headers (Auth, Session-Id, Session-Name).
 * Does NOT set Session-Path — that is managed per-agent by the extension.
 *
 * Mutates the model in place — pass a cloned copy if the original must be preserved.
 * Returns true if Helicone was configured, false if skipped (no API key).
 */
export function configureHeliconeModel(
  model: Model<any>,
  heliconeApiKey: string | undefined,
  sessionId: string,
): boolean {
  if (!heliconeApiKey || !isRecord(model)) return false

  const currentBaseUrl = typeof model.baseUrl === "string" ? model.baseUrl : ""
  if (currentBaseUrl === ORIGINAL_OPENROUTER_URL) {
    model.baseUrl = HELICONE_OPENROUTER_PROXY
  }

  const existing = isRecord(model.headers) ? (model.headers as Record<string, string>) : {}
  model.headers = {
    ...existing,
    "Helicone-Auth": `Bearer ${heliconeApiKey}`,
    "Helicone-Session-Id": sessionId,
    "Helicone-Session-Name": sessionId,
  }

  return true
}

/**
 * Clone a model object with its own separate headers object.
 * Each agent needs its own clone to avoid concurrent writes to shared Session-Path.
 */
export function cloneModelForAgent(model: Model<any>): Model<any> {
  if (!isRecord(model)) return model
  const cloned = { ...model }
  if (isRecord(model.headers)) {
    cloned.headers = { ...model.headers }
  }
  return cloned as Model<any>
}

/**
 * Build a Helicone session path segment.
 *
 * Pattern (mirrors Python core):
 *   /interact-{n}:{label}/agent:{agentId}/turn-{t}
 */
export function buildSessionPath(
  interactPrefix: string,
  agentId: string,
  turnIndex: number,
): string {
  return `${interactPrefix}/agent:${sanitizePathSegment(agentId)}/turn-${turnIndex}`
}

/**
 * Build the interact prefix from counter and user message.
 *
 *   /interact-{n}:{label}
 *
 * Label is the first 30 characters of the message, sanitized for use in a path segment.
 */
export function buildInteractPrefix(interactIndex: number, message: string): string {
  const label = sanitizePathSegment(message).slice(0, 30)
  return `/interact-${interactIndex}:${label}`
}

/**
 * Create a Helicone tracing extension for an agent.
 *
 * Each agent receives its own cloned model (via cloneModelForAgent), so concurrent
 * agents writing to their own headers don't interfere with each other.
 *
 * The extension tracks turn count and updates the agent's model.headers["Helicone-Session-Path"]
 * in `turn_start` (fires before the provider reads headers to build the HTTP client).
 *
 * `getInteractPrefix` is a getter so that interactive-mode prompts can update the
 * prefix between prompt() calls (via AgentManager.updateInteractPrefix).
 */
export function createHeliconeExtension(
  model: Model<any>,
  agentId: string,
  getInteractPrefix: () => string,
): ExtensionFactory {
  return (pi) => {
    if (!isRecord(model) || !isRecord(model.headers)) return

    const headers = model.headers as Record<string, string>
    let turnIndex = 0

    // Set initial path
    headers["Helicone-Session-Path"] = buildSessionPath(getInteractPrefix(), agentId, turnIndex)

    // agent_start fires once per prompt() call — reset turn counter for each new interact
    pi.on("agent_start", () => {
      turnIndex = 0
      headers["Helicone-Session-Path"] = buildSessionPath(getInteractPrefix(), agentId, turnIndex)
    })

    pi.on("turn_start", () => {
      headers["Helicone-Session-Path"] = buildSessionPath(getInteractPrefix(), agentId, turnIndex)
    })

    pi.on("turn_end", () => {
      turnIndex += 1
    })
  }
}

// --- Private helpers ---

/**
 * Sanitize a string for use as a single segment in a Helicone session path.
 * HTTP headers only support ASCII, so non-ASCII characters are removed.
 * Also removes `/`, `:`, newlines, and collapses whitespace.
 */
function sanitizePathSegment(text: string): string {
  return text
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[\/:\n\r]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

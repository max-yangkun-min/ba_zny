import { createContext } from "react"
import type { BladeClient } from "@blade-hq/agent-client"

export const BladeContext = createContext<BladeClient | null>(null)

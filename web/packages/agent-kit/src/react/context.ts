import { createContext } from "react"
import type { BladeClient } from "../client"

export const BladeContext = createContext<BladeClient | null>(null)

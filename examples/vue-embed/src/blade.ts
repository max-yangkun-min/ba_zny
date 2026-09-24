import { BladeClient } from "@blade-hq/agent-client"

export const baUrl = import.meta.env.VITE_BA_URL ?? "http://ly-dev:8020"
export const client = new BladeClient({ baseUrl: baUrl })

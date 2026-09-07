import type { ChatProject } from "@blade-hq/agent-client"
import { getClient } from "./client"

const resource = () => getClient().chatProjects

export type { ChatProject }
export const listChatProjects = () => resource().list()
export const createChatProject = (payload: { name: string; instructions?: string }) => resource().create(payload)
export const updateChatProject = (id: string, payload: { name?: string; instructions?: string }) => resource().update(id, payload)
export const deleteChatProject = (id: string) => resource().delete(id)

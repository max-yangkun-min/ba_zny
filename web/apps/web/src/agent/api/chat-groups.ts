import type { ChatGroup } from "@blade-hq/agent-client/internal"
import { getClient } from "./client"

const resource = () => getClient().chatGroups

export type { ChatGroup }
export const listChatGroups = () => resource().list()
export const createChatGroup = (payload: { name: string; instructions?: string }) => resource().create({ ...payload, initiator: "ui" })
export const updateChatGroup = (id: string, payload: { name?: string; instructions?: string }) => resource().update(id, payload)
export const deleteChatGroup = (id: string, options?: { deleteWorkspace?: boolean }) => resource().delete(id, options)

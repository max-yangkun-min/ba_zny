import type { ChatGroup } from "@blade-hq/agent-client/internal"
import { getClient } from "./client"

const resource = () => getClient().chatGroups

export type { ChatGroup }
export const listChatGroups = () => resource().list()
export const createChatGroup = (payload: { name: string; instructions?: string }) => resource().create({ ...payload, initiator: "ui" })
export const updateChatGroup = (id: string, payload: { name?: string; instructions?: string }) => resource().update(id, payload)
export const deleteChatGroup = (id: string, options?: { deleteWorkspace?: boolean }) => resource().delete(id, options)

export type { ChatGroupRole, ChatGroupMember, ChatGroupTask, CreateChatGroupTask, UpdateChatGroupTask, ChatGroupAsset, ChatGroupAssetList } from "@blade-hq/agent-client/internal"
export const listMembers = (id: string) => resource().listMembers(id)
export const addMembers = (id: string, userIds: string[], role: "editor" | "viewer") => resource().addMembers(id, userIds, role)
export const updateMember = (id: string, userId: string, role: "editor" | "viewer") => resource().updateMember(id, userId, role)
export const removeMember = (id: string, userId: string) => resource().removeMember(id, userId)
export const listTasks = (id: string) => resource().listTasks(id)
export const createTask = (id: string, payload: Parameters<ReturnType<typeof resource>["createTask"]>[1]) => resource().createTask(id, payload)
export const updateTask = (id: string, taskId: string, payload: Parameters<ReturnType<typeof resource>["updateTask"]>[2]) => resource().updateTask(id, taskId, payload)
export const deleteTask = (id: string, taskId: string) => resource().deleteTask(id, taskId)
export const listAssets = (id: string) => resource().listAssets(id)
export const readAsset = (id: string, path: string, signal?: AbortSignal) => resource().readAsset(id, path, signal)
export const readAssetPreview = (id: string, path: string, signal?: AbortSignal) => resource().readAssetPreview(id, path, signal)
export const uploadAsset = (id: string, file: File, path: string, message?: string) => resource().uploadAsset(id, file, path, message)
export const createAssetFolder = (id: string, path: string) => resource().createAssetFolder(id, path)
export const deleteAsset = (id: string, path: string) => resource().deleteAsset(id, path)

import { create } from "zustand"
import type { GisGoal, GisMapCommand, GisResource, GisTarget } from "../schemas/gis"
import { createClientActions, type ClientAwareState } from "./client-aware"

const EMPTY_GOALS: GisGoal[] = []
const EMPTY_RESOURCES: GisResource[] = []
const EMPTY_TARGETS: GisTarget[] = []
const EMPTY_COMMANDS: GisMapCommand[] = []

interface GisStateStore extends ClientAwareState {
  goalsBySession: Record<string, GisGoal[]>
  resourcesBySession: Record<string, GisResource[]>
  targetsBySession: Record<string, GisTarget[]>
  pendingMapCommandsBySession: Record<string, GisMapCommand[]>
  setGoals: (sessionId: string, goals: GisGoal[]) => void
  setResources: (sessionId: string, resources: GisResource[]) => void
  setTargets: (sessionId: string, targets: GisTarget[]) => void
  pushMapCommand: (
    sessionId: string,
    command: Omit<GisMapCommand, "id" | "createdAt">,
  ) => void
  consumeMapCommand: (sessionId: string, commandId: string) => void
  getGoals: (sessionId: string) => GisGoal[]
  getResources: (sessionId: string) => GisResource[]
  getTargets: (sessionId: string) => GisTarget[]
  getPendingMapCommands: (sessionId: string) => GisMapCommand[]
}

function newCommandId() {
  if (typeof globalThis !== "undefined" && "crypto" in globalThis) {
    return globalThis.crypto?.randomUUID?.() ?? `gis-map-${Date.now()}-${Math.random()}`
  }
  return `gis-map-${Date.now()}-${Math.random()}`
}

export const useGisStore = create<GisStateStore>()((set, get) => ({
  ...createClientActions(set),
  goalsBySession: {},
  resourcesBySession: {},
  targetsBySession: {},
  pendingMapCommandsBySession: {},

  setGoals: (sessionId, goals) => {
    set((state) => ({
      goalsBySession: { ...state.goalsBySession, [sessionId]: goals },
    }))
  },

  setResources: (sessionId, resources) => {
    set((state) => ({
      resourcesBySession: { ...state.resourcesBySession, [sessionId]: resources },
    }))
  },

  setTargets: (sessionId, targets) => {
    set((state) => ({
      targetsBySession: { ...state.targetsBySession, [sessionId]: targets },
    }))
  },

  pushMapCommand: (sessionId, command) => {
    set((state) => ({
      pendingMapCommandsBySession: {
        ...state.pendingMapCommandsBySession,
        [sessionId]: [
          ...(state.pendingMapCommandsBySession[sessionId] ?? EMPTY_COMMANDS),
          {
            ...command,
            id: newCommandId(),
            createdAt: Date.now(),
          },
        ],
      },
    }))
  },

  consumeMapCommand: (sessionId, commandId) => {
    set((state) => ({
      pendingMapCommandsBySession: {
        ...state.pendingMapCommandsBySession,
        [sessionId]: (state.pendingMapCommandsBySession[sessionId] ?? EMPTY_COMMANDS).filter(
          (command) => command.id !== commandId,
        ),
      },
    }))
  },

  getGoals: (sessionId) => get().goalsBySession[sessionId] ?? EMPTY_GOALS,
  getResources: (sessionId) => get().resourcesBySession[sessionId] ?? EMPTY_RESOURCES,
  getTargets: (sessionId) => get().targetsBySession[sessionId] ?? EMPTY_TARGETS,
  getPendingMapCommands: (sessionId) =>
    get().pendingMapCommandsBySession[sessionId] ?? EMPTY_COMMANDS,
}))

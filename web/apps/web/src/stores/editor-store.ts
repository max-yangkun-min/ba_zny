import { apiFetchText } from "@blade-hq/agent-kit/react"
import { create } from "zustand"

export interface OpenedFile {
  path: string
  content: string
  isDirty: boolean
  isLoading: boolean
  baseline: string | null
  conflictBaseline: string | null
}

interface EditorState {
  openedFiles: Record<string, OpenedFile>
  activeFile: string | null
  openFile: (
    sessionId: string,
    filePath: string,
    content: string,
    isLoading?: boolean,
  ) => void
  syncFileContent: (sessionId: string, filePath: string, content: string) => void
  refreshFiles: (sessionId: string, filePaths?: string[]) => Promise<void>
  closeFile: (sessionId: string, filePath: string) => void
  setActiveFile: (sessionId: string, filePath: string | null) => void
  updateContent: (sessionId: string, filePath: string, content: string) => void
  setFileLoading: (sessionId: string, filePath: string, isLoading: boolean) => void
  clearDirty: (sessionId: string, filePath: string) => void
  setBaseline: (sessionId: string, filePath: string, baseline: string) => void
  completeSave: (sessionId: string, filePath: string, savedContent: string) => void
  getFile: (sessionId: string, filePath: string) => OpenedFile | null
  revertToBaseline: (sessionId: string, filePath: string) => void
  getActiveFile: (sessionId: string) => OpenedFile | null
}

export const useEditorStore = create<EditorState>((set, get) => ({
  openedFiles: {},
  activeFile: null,

  openFile: (
    sessionId: string,
    filePath: string,
    content: string,
    isLoading = false,
  ) => {
    set((state) => ({
      openedFiles: {
        ...state.openedFiles,
        [`${sessionId}:${filePath}`]: {
          path: filePath,
          content,
          isDirty: false,
          isLoading,
          baseline: null,
          conflictBaseline: null,
        },
      },
      activeFile: `${sessionId}:${filePath}`,
    }))
  },

  syncFileContent: (sessionId: string, filePath: string, content: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }
      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            content,
            isDirty: false,
            isLoading: false,
            baseline: content,
            conflictBaseline: null,
          },
        },
      }
    })
  },

  refreshFiles: async (sessionId: string, filePaths?: string[]) => {
    const prefix = `${sessionId}:`
    const currentState = get()
    const targetPaths = (
      filePaths?.length
        ? Array.from(new Set(filePaths))
        : Object.entries(currentState.openedFiles)
            .filter(([key]) => key.startsWith(prefix))
            .map(([, file]) => file.path)
    ).filter((filePath) => Boolean(get().openedFiles[`${sessionId}:${filePath}`]))

    if (targetPaths.length === 0) {
      return
    }

    await Promise.allSettled(
      targetPaths.map(async (filePath) => {
        const key = `${sessionId}:${filePath}`
        const existingFile = get().openedFiles[key]
        if (!existingFile) {
          return
        }

        get().setFileLoading(sessionId, filePath, true)
        try {
          const content = await apiFetchText(
            `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(filePath)}`,
          )
          const latestFile = get().openedFiles[key]
          if (!latestFile) {
            return
          }
          if (latestFile.isDirty) {
            set((state) => {
              const dirtyFile = state.openedFiles[key]
              if (!dirtyFile) {
                return state
              }
              return {
                openedFiles: {
                  ...state.openedFiles,
                  [key]: {
                    ...dirtyFile,
                    conflictBaseline: content,
                  },
                },
              }
            })
            return
          }
          get().syncFileContent(sessionId, filePath, content)
        } catch (error) {
          console.error(`Failed to refresh file: ${filePath}`, error)
        } finally {
          const latestFile = get().openedFiles[key]
          if (latestFile) {
            get().setFileLoading(sessionId, filePath, false)
          }
        }
      }),
    )
  },

  closeFile: (sessionId: string, filePath: string) => {
    set((state) => {
      const key = `${sessionId}:${filePath}`
      const { [key]: _, ...rest } = state.openedFiles

      // If closing the active file, find another file in the same session to activate
      let newActiveFile = state.activeFile
      if (state.activeFile === key) {
        const remainingFiles = Object.entries(rest).filter(([k]) =>
          k.startsWith(`${sessionId}:`),
        )
        if (remainingFiles.length > 0) {
          newActiveFile = remainingFiles[0][0]
        } else {
          newActiveFile = null
        }
      }

      return {
        openedFiles: rest,
        activeFile: newActiveFile,
      }
    })
  },

  setActiveFile: (sessionId: string, filePath: string | null) => {
    set({
      activeFile: filePath ? `${sessionId}:${filePath}` : null,
    })
  },

  updateContent: (sessionId: string, filePath: string, content: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]

      if (!existingFile || existingFile.content === content) {
        return state
      }

      const baseline = existingFile.conflictBaseline ?? existingFile.baseline

      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            content,
            isDirty: content !== (baseline ?? ""),
          },
        },
      }
    })
  },

  setFileLoading: (sessionId: string, filePath: string, isLoading: boolean) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }
      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            isLoading,
          },
        },
      }
    })
  },

  clearDirty: (sessionId: string, filePath: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }
      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            isDirty: false,
            baseline: existingFile.content,
            conflictBaseline: null,
          },
        },
      }
    })
  },

  setBaseline: (sessionId: string, filePath: string, baseline: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }
      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            baseline,
          },
        },
      }
    })
  },

  completeSave: (sessionId: string, filePath: string, savedContent: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }

      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            isDirty: existingFile.content !== savedContent,
            baseline: savedContent,
            conflictBaseline: null,
          },
        },
      }
    })
  },

  getFile: (sessionId: string, filePath: string) => {
    const state = get()
    const key = `${sessionId}:${filePath}`
    return state.openedFiles[key] || null
  },

  revertToBaseline: (sessionId: string, filePath: string) => {
    const key = `${sessionId}:${filePath}`
    set((state) => {
      const existingFile = state.openedFiles[key]
      if (!existingFile) {
        return state
      }
      const baseline = existingFile.conflictBaseline ?? existingFile.baseline ?? ""
      return {
        openedFiles: {
          ...state.openedFiles,
          [key]: {
            ...existingFile,
            content: baseline,
            isDirty: false,
            conflictBaseline: null,
          },
        },
      }
    })
  },

  getActiveFile: (_sessionId: string) => {
    const state = get()
    if (!state.activeFile) return null
    return state.openedFiles[state.activeFile] || null
  },
}))

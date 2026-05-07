import { create } from "zustand"
import { serializeDiffsForAgent as serializeDiffs } from "../utils/diff"
import type { CoEditStoreState, FileDiff, QuotePayload } from "../types"

function withNextDiffs(
  pendingDiffs: Record<string, FileDiff>,
  filePath: string,
  nextDiff?: FileDiff,
) {
  if (nextDiff) {
    return {
      ...pendingDiffs,
      [filePath]: nextDiff,
    }
  }

  const { [filePath]: _, ...rest } = pendingDiffs
  return rest
}

function removeSentQuotes(pendingQuotes: QuotePayload[], sentQuotes: QuotePayload[]) {
  const nextQuotes = [...pendingQuotes]
  for (const sentQuote of sentQuotes) {
    const index = nextQuotes.findIndex(
      (quote) => quote.filePath === sentQuote.filePath && quote.text === sentQuote.text,
    )
    if (index !== -1) {
      nextQuotes.splice(index, 1)
    }
  }
  return nextQuotes
}

export function serializeQuotesForAgent(quotes: QuotePayload[]) {
  if (quotes.length === 0) {
    return ""
  }

  const sections = quotes.map((quote, index) => {
    const quotedText = quote.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n")

    return `### 引用 ${index + 1} (${quote.filePath})\n${quotedText}`
  })

  return ["<user_quotes>", "用户引用了以下内容：", "", ...sections, "</user_quotes>"].join("\n\n")
}

export const useCoEditStore = create<CoEditStoreState>((set, get) => ({
  pendingDiffs: {},
  diffStatus: "idle",
  sendingDiffs: {},
  pendingQuotes: [],
  sendingQuotes: [],

  upsertDiff: (diff) => {
    set((state) => ({
      pendingDiffs: withNextDiffs(state.pendingDiffs, diff.filePath, diff),
    }))
  },

  removeDiff: (filePath) => {
    set((state) => ({
      pendingDiffs: withNextDiffs(state.pendingDiffs, filePath),
      diffStatus:
        Object.keys(withNextDiffs(state.pendingDiffs, filePath)).length === 0
          ? "idle"
          : state.diffStatus,
    }))
  },

  clearDiffs: () => {
    set({
      pendingDiffs: {},
      diffStatus: "idle",
      sendingDiffs: {},
    })
  },

  markSending: () => {
    set((state) => ({
      diffStatus: "sending",
      sendingDiffs: state.pendingDiffs,
      sendingQuotes: state.pendingQuotes,
    }))
  },

  resetDiffStatus: () => {
    set({ diffStatus: "idle", sendingDiffs: {}, sendingQuotes: [] })
  },

  finalizeSentDiffs: () => {
    set((state) => {
      const sendingEntries = Object.entries(state.sendingDiffs)
      if (sendingEntries.length === 0) {
        return {
          diffStatus: "idle",
        }
      }

      let nextDiffs = state.pendingDiffs
      for (const [filePath, sentDiff] of sendingEntries) {
        const currentDiff = nextDiffs[filePath]
        if (currentDiff && currentDiff.diff === sentDiff.diff) {
          nextDiffs = withNextDiffs(nextDiffs, filePath)
        }
      }

      return {
        pendingDiffs: nextDiffs,
        diffStatus: "idle",
        sendingDiffs: {},
      }
    })
  },

  finalizeSentQuotes: () => {
    set((state) => {
      const sentQuotes = state.sendingQuotes
      if (sentQuotes.length === 0) {
        return {}
      }
      return {
        pendingQuotes: removeSentQuotes(state.pendingQuotes, sentQuotes),
        sendingQuotes: [],
      }
    })
  },

  addQuote: (quote) => {
    set((state) => ({
      pendingQuotes: [...state.pendingQuotes, quote],
    }))
  },

  removeQuote: (index) => {
    set((state) => ({
      pendingQuotes: state.pendingQuotes.filter((_, currentIndex) => currentIndex !== index),
    }))
  },

  clearQuotes: () => {
    set({
      pendingQuotes: [],
      sendingQuotes: [],
    })
  },

  serializeDiffsForAgent: () => {
    const { pendingDiffs } = get()
    return serializeDiffs(Object.values(pendingDiffs))
  },

  serializeQuotesForAgent: () => {
    const { pendingQuotes } = get()
    return serializeQuotesForAgent(pendingQuotes)
  },
}))

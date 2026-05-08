import { useEffect, useState } from 'react'
import { emitGlobalError } from '@/lib/global-error'

export interface DemoItem {
  id: number
  title: string
  summary?: string
  category: string
  details: Record<string, unknown>
}

export interface UseDemoItemsResult {
  items: DemoItem[]
  loading: boolean
  error: string | null
  refetch: () => Promise<void>
}

function extractServerErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>
  const message = typeof data.message === 'string' ? data.message : null
  const traceback = typeof data.traceback === 'string' ? data.traceback : null

  if (message && traceback) {
    return `${message}\n\n${traceback}`
  }
  if (message) {
    return message
  }
  return null
}

export function useDemoItems(): UseDemoItemsResult {
  const [items, setItems] = useState<DemoItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchDemoItems = async () => {
    try {
      setLoading(true)
      setError(null)

      const response = await fetch('/api/v1/demo/items')
      if (!response.ok) {
        let serverMessage: string | null = null
        try {
          const payload = (await response.json()) as unknown
          serverMessage = extractServerErrorMessage(payload)
        } catch {
          serverMessage = null
        }

        if (response.status === 500 && serverMessage) {
          emitGlobalError({
            message: serverMessage,
            source: 'GET /api/v1/demo/items',
            status: 500,
          })
          throw new Error(serverMessage)
        }

        throw new Error(serverMessage ?? `HTTP error! status: ${response.status}`)
      }

      const data = (await response.json()) as DemoItem[]
      setItems(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch demo items')
      console.error('Error fetching demo items:', err)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void fetchDemoItems()
  }, [])

  return {
    items,
    loading,
    error,
    refetch: fetchDemoItems,
  }
}

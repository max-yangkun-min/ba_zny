import { useEffect, useState } from 'react'
import { requestJson } from '@/lib/http'

export interface DemoItem {
  id: number
  title: string
  summary?: string
  category: string
  details: Record<string, unknown>
}

export interface CreateDemoData {
  title: string
  content: string
  category: string
}

export interface UseDemoItemsResult {
  items: DemoItem[]
  loading: boolean
  error: string | null
  refetch: () => Promise<void>
  addDemo: (data: CreateDemoData) => Promise<DemoItem>
}

export function useDemoItems(): UseDemoItemsResult {
  const [items, setItems] = useState<DemoItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchDemoItems = async () => {
    try {
      setLoading(true)
      setError(null)

      const data = await requestJson<DemoItem[]>('/api/v1/demo/items')
      setItems(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch demo items')
      console.error('Error fetching demo items:', err)
    } finally {
      setLoading(false)
    }
  }

  const addDemo = async (data: CreateDemoData): Promise<DemoItem> => {
    const item = await requestJson<DemoItem>(
      '/api/v1/demo/items',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      },
      { source: 'POST /api/v1/demo/items' },
    )

    setItems((prev) => [...prev, item])
    return item
  }

  useEffect(() => {
    void fetchDemoItems()
  }, [])

  return {
    items,
    loading,
    error,
    refetch: fetchDemoItems,
    addDemo,
  }
}

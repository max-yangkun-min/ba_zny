import { useEffect, useState } from 'react'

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
        throw new Error(`HTTP error! status: ${response.status}`)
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

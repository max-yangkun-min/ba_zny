import { useEffect, useState } from "react"

/**
 * 按 key 异步取一个值（聊天组件里零星的文件读取用，不引入请求缓存库）。
 * key 变化或卸载时中止在途请求；过期结果不写回。
 */
export function useAsyncValue<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
): { data: T | undefined; error: Error | null } {
  const [result, setResult] = useState<{ key: string; data?: T; error: Error | null } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只按 key 重取，load 每次渲染都是新闭包
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ key, data, error: null })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ key, error: error instanceof Error ? error : new Error(String(error)) })
        }
      },
    )
    return () => controller.abort()
  }, [key])
  const current = result && result.key === key ? result : null
  return { data: current?.data, error: current?.error ?? null }
}

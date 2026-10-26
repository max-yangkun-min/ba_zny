/** Only read-only session lists retry; authentication failures need user action. */
export const sessionListQueryOptions = {
  retry: (failureCount: number, error: unknown): boolean => {
    const status = (error as { status?: number } | null)?.status
    return failureCount < 2 && (
      error instanceof TypeError || status === 408 || status === 429 ||
      (typeof status === "number" && status >= 500 && status < 600)
    )
  },
}

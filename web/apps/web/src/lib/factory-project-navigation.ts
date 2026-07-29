export function factoryProjectPath(projectId: string | number) {
  return `/p/${encodeURIComponent(String(projectId))}`
}

export function factoryProjectSessionPath(
  projectId: string | number,
  sessionId: string,
  options?: { focus?: "start"; turnId?: string | null },
) {
  const base = `${factoryProjectPath(projectId)}/chat/${encodeURIComponent(sessionId)}`
  if (options?.turnId) return `${base}?turn=${encodeURIComponent(options.turnId)}`
  return options?.focus === "start" ? `${base}?focus=start` : base
}

/** Match a batch upload response to the submitted attachments by input position. */
export function uploadedPathsById<T extends { id: string }>(
  attachments: readonly T[],
  results: readonly { index: number; path?: string; error?: string }[],
): Map<string, string> {
  const paths = new Map<string, string>()
  for (const result of results) {
    const attachment = attachments[result.index]
    if (attachment && result.path) paths.set(attachment.id, result.path)
  }
  return paths
}

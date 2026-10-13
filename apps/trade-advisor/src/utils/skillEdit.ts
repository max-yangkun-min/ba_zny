/** Editing must start from a persisted record after loading succeeds. */
export function loadedSkill<T extends { id: string; prompt: string }>(
  record: T | null | undefined, loading: boolean, error: string | null,
): T | null {
  return !loading && !error && record?.id ? record : null;
}

export function needsShortPromptConfirmation(original: string, draft: string): boolean {
  return original.length > 0 && draft.length < original.length / 2;
}

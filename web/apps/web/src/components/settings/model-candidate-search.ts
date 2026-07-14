export function filterModelCandidates(models: string[], search: string): string[] {
  const query = search.trim().toLocaleLowerCase()
  if (!query) return models
  return models.filter((model) => model.toLocaleLowerCase().includes(query))
}

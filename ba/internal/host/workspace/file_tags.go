package workspace

// NormalizeFileTags shares the file-management contract with runner writes:
// whitespace folding, Unicode length limits, deduplication and at most 3 tags.
func NormalizeFileTags(value any) []string { return normalizeTags(value) }

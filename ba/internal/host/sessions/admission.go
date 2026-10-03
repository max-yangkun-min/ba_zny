package sessions

// AdmissionLogSeq identifies execution and visible-history changes, excluding
// late detached annotations. It covers ordinary/manual run controls and replay
// messages without introducing a reservation or another source of state.
func AdmissionLogSeq(history History) uint64 {
	var latest uint64
	for _, entry := range history.Entries {
		if IsDetachedAnnotation(entry.Kind) || entry.Kind == "run_rejected" {
			continue
		}
		boundary := entry.ID != "" || entry.Kind == "run_start" || entry.Kind == "run_end" || entry.Kind == "session_header" || entry.Kind == "truncate"
		if boundary && entry.LogSeq > latest {
			latest = entry.LogSeq
		}
	}
	return latest
}

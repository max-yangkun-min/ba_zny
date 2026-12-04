package sessions

// AdmissionLogSeq identifies execution and visible-history changes, excluding
// late detached annotations. It covers ordinary/manual run controls and replay
// messages without introducing a reservation or another source of state.
func AdmissionLogSeq(history History) uint64 {
	var latest uint64
	for _, entry := range history.Entries {
		if isAdmissionBoundary(entry.Kind, entry.ID) && entry.LogSeq > latest {
			latest = entry.LogSeq
		}
	}
	return latest
}

func isAdmissionBoundary(kind, id string) bool {
	if IsDetachedAnnotation(kind) || kind == "run_rejected" {
		return false
	}
	return id != "" || kind == "run_start" || kind == "run_end" || kind == "session_header" || kind == "truncate"
}

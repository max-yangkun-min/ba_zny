package sessions

// ActiveBranchTip reconstructs the branch selected by the append-only
// session.jsonl stream. A History value intentionally keeps raw records
// instead of a second mutable branch cursor, so read-only consumers can
// recover the same default branch as JsonlHistoryStore.
//
// The returned pointer is always non-nil. An empty value represents the valid
// state in which the history has no active branch (for example, a rewind
// marker with a null target).
func (h History) ActiveBranchTip() *string {
	active := ""
	for _, entry := range h.Entries {
		if IsDetachedAnnotation(entry.Kind) {
			continue
		}
		switch entry.Kind {
		case "session_header":
			continue
		case "rewind_marker":
			// Entry's typed TargetID is empty for a null or missing target,
			// matching JsonlHistoryStore's reset-to-no-branch behavior.
			active = entry.TargetID
			continue
		}
		if entry.ID == "" {
			continue
		}
		// mark_deprecated and restore_deprecated are branch-chain records in
		// the Python store, so they follow the ordinary activation rule.
		if entry.ActivateBranch == nil || *entry.ActivateBranch {
			active = entry.ID
		}
	}
	return &active
}

package sessions

import "time"

// RecoveryCandidates uses the six persisted SessionStatus values.
func RecoveryCandidates(bind string) string {
	return `(status IN ('created','running','waiting_for_input')
	OR (status IN ('completed','failed','interrupted') AND updated_at >= ` + bind + "))"
}

// RecoveryCutoff compares UTC ISO timestamps from Python and Go at whole-second
// precision. Both stores use a T separator, with different fractional and zone suffixes.
func RecoveryCutoff(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05")
}

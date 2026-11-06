package loop

import "testing"

// A configuration change must not revoke admission from a run that already
// started: renewals reuse the limit resolved at claim time, so a lower limit
// only affects the next run.
func TestSessionLimitIsResolvedOncePerUser(t *testing.T) {
	var lookups []string
	engine := &Engine{UserLimit: 4, UserLimitFor: func(userID string) int {
		lookups = append(lookups, userID)
		switch userID {
		case "alice":
			return 9
		case "bob":
			return 0
		}
		return -1
	}}
	if got := engine.sessionLimit("alice"); got != 9 {
		t.Fatalf("got %d, want the configured 9", got)
	}
	// Zero and negative both mean "nothing usable": the start-up value applies
	// instead of an unusable limit that would reject every run.
	if got := engine.sessionLimit("bob"); got != 4 {
		t.Fatalf("zero must fall back to UserLimit, got %d", got)
	}
	if got := engine.sessionLimit("carol"); got != 4 {
		t.Fatalf("negative must fall back to UserLimit, got %d", got)
	}
	if len(lookups) != 3 {
		t.Fatalf("expected one lookup per call, got %d", len(lookups))
	}
}

func TestSessionLimitUsesStartupValueWithoutResolver(t *testing.T) {
	engine := &Engine{UserLimit: 4}
	if got := engine.sessionLimit("alice"); got != 4 {
		t.Fatalf("got %d, want 4", got)
	}
}

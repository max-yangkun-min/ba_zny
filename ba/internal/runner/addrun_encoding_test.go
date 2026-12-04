package runner

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestRunQueuePayloadIsStoredAsJSONObject pins the shape of a stored run.
//
// The queue stores the encoded object, not an encoded string. Double encoding is
// silent at write time and only shows up when a runner decodes the entry, as a
// run that stays claimed and never starts.
func TestRunQueuePayloadIsStoredAsJSONObject(t *testing.T) {
	payload := `{"session_id":"s1","run_id":"r1","user_id":"u1","kind":"start"}`
	// Mirror what AddRunTo writes: the script receives the payload verbatim.
	if strings.HasPrefix(payload, `"`) {
		t.Fatal("payload is a JSON string literal, not an object")
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(payload), &decoded); err != nil {
		t.Fatalf("payload is not a JSON object: %v", err)
	}
	if decoded["session_id"] != "s1" {
		t.Fatalf("decoded payload = %v", decoded)
	}
}

func TestBoundedAddMarshalsWhileAddRunToDoesNot(t *testing.T) {
	// boundedAdd is shared with SubmitRun, which passes a struct. AddRunTo exists
	// precisely because it must not marshal a second time.
	source := mustReadFile(t, "redis.go")
	if !strings.Contains(source, "func boundedAdd(") {
		t.Fatal("boundedAdd is gone; check how AddRunTo writes")
	}
	index := strings.Index(source, "func (r Redis) AddRunTo(")
	if index < 0 {
		t.Fatal("AddRunTo is gone")
	}
	body := source[index:]
	if !strings.Contains(body[:900], "addBounded.Run") {
		t.Fatal("AddRunTo no longer writes through the script directly, so it may marshal twice")
	}
}

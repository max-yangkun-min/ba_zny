package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestQueuedChannelContextRetainsPayloadAndCancellationClearsOnlyItsRequest(t *testing.T) {
	workspace := t.TempDir()
	directory := filepath.Join(workspace, ".resource-meta", "s1", "channel-context")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	path := func(request string) string {
		digest := sha256.Sum256([]byte(request))
		return filepath.Join(directory, hex.EncodeToString(digest[:])+".json")
	}
	payload := []byte(`{"context":{"channel":"feishu","recent_messages":[{"text":"你好 <quote>"}]},"queued":false,"extension":9007199254740993}`)
	for _, request := range []string{"first", "second"} {
		if err := os.WriteFile(path(request), payload, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := markQueueRequestContext(workspace, "s1", "first"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path("first"))
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]json.RawMessage
	if err = json.Unmarshal(raw, &value); err != nil {
		t.Fatal(err)
	}
	if string(value["queued"]) != "true" || string(value["extension"]) != "9007199254740993" {
		t.Fatalf("context changed: %s", raw)
	}
	if err = clearQueueRequestContext(workspace, "s1", "first"); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path("first")); !os.IsNotExist(err) {
		t.Fatalf("cancelled context remains: %v", err)
	}
	if raw, err = os.ReadFile(path("second")); err != nil || string(raw) != string(payload) {
		t.Fatalf("another request changed: %s %v", raw, err)
	}
	if err = markQueueRequestContext(workspace, "s1", "missing"); err != nil {
		t.Fatal(err)
	}
	if err = clearQueueRequestContext(workspace, "../s1", "second"); err == nil {
		t.Fatal("invalid session path accepted")
	}
}

package loop

import (
	"encoding/json"
	"testing"
)

func TestToolResultANSIRepr(t *testing.T) {
	raw := json.RawMessage(`{"content":{"output":"\u001b[31mERR\u001b[0m"}}`)
	if got, want := toolResultText(raw, nil), `{'output': '\x1b[31mERR\x1b[0m'}`; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func TestOrderedAnswerUnicodeSeparators(t *testing.T) {
	raw := json.RawMessage(`{"tool_call_id":"call-1","answer":"\u2028\u2029"}`)
	if got, want := orderedAnswerContent(raw), "{\"answer\": \"\u2028\u2029\"}"; got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

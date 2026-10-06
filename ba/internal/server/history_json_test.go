package server

import (
	"bytes"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"io"
	"reflect"
	"testing"
)

func TestEntryMapPreservesJSONBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name    string
		raw     json.RawMessage
		invalid bool
	}{
		{"large-number", json.RawMessage(`{"count":9007199254740993,"html":"<年报>&","escaped":"\u2028"}`), false},
		{"non-finite", json.RawMessage(`{"score":NaN,"max":Infinity}`), false},
		{"trailing", json.RawMessage(`{} {}`), true},
		{"truncated", json.RawMessage(`{"x":`), true},
		{"invalid-utf8", json.RawMessage{'"', 0xff, '"'}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := sessions.Entry{Kind: "message", ID: "m1", Extra: map[string]json.RawMessage{"data": tc.raw}}
			got, err := entryMap(entry)
			if tc.invalid {
				if err == nil {
					t.Fatal("invalid history accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			// Compare with the previous wire round trip, including number precision.
			raw, err := json.Marshal(entry)
			if err != nil {
				t.Fatal(err)
			}
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.UseNumber()
			var want map[string]any
			if err = decoder.Decode(&want); err != nil {
				t.Fatal(err)
			}
			var trailing any
			if err = decoder.Decode(&trailing); err != io.EOF {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("got %#v want %#v", got, want)
			}
		})
	}
}

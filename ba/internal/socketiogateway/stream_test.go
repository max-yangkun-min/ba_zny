package socketiogateway

import (
	"encoding/json"
	"github.com/zishang520/socket.io/v3/pkg/types"
	"reflect"
	"testing"
)

func TestStreamContinuityAfterTrim(t *testing.T) {
	cases := []struct {
		name, after, tail string
		rows              []streamRow
		valid             bool
	}{
		{"idle", "100-1", "100-1", nil, true},
		{"empty trim", "100-1", "300-0", nil, false},
		{"trim already consumed", "100-1", "900-0", []streamRow{{id: "900-0", prev: "100-1"}}, true},
		{"first missing", "100-1", "300-0", []streamRow{{id: "300-0", prev: "200-0"}}, false},
		{"middle missing", "100-1", "900-0", []streamRow{{id: "200-0", prev: "100-1"}, {id: "900-0", prev: "500-0"}}, false},
		{"reset", "100-1", "0-0", nil, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := continuous(c.rows, c.after, c.tail); got != c.valid {
				t.Fatalf("continuous=%v", got)
			}
		})
	}
}
func TestNestedBinaryAndUserMarkersStayDistinct(t *testing.T) {
	input := []any{map[string]any{"pcm": types.NewBytesBuffer([]byte{0, 255, 17}), "user": map[string]any{"_binary": "hello", "value": []any{"bytes", float64(0)}}}, nil, float64(9007199254740991)}
	raw, err := json.Marshal(encode(input))
	if err != nil {
		t.Fatal(err)
	}
	var wire wireValue
	if err = json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	got, err := decode(wire)
	if err != nil {
		t.Fatal(err)
	}
	items := got.([]any)
	m := items[0].(map[string]any)
	if !reflect.DeepEqual(m["pcm"].(types.BufferInterface).Bytes(), []byte{0, 255, 17}) {
		t.Fatal("PCM changed")
	}
	if !reflect.DeepEqual(m["user"], input[0].(map[string]any)["user"]) {
		t.Fatal("user dictionary changed")
	}
	if items[1] != nil || items[2] != input[2] {
		t.Fatal("scalar changed")
	}
}

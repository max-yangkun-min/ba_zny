package serverapi

import (
	"encoding/json"
	"testing"
)

func TestEntitySnapshotKeepsFailureAndEmptyDistinct(t *testing.T) {
	for _, test := range []struct{ input, status string }{
		{`{"plugin_context":{"refs":[],"content":""}}`, "absent"},
		{`{"plugin_context":{"refs":[{"id":"b"}],"content":"B读取失败","version":"new"}}`, "present"},
		{`{"plugin_context":{"refs":[{"id":"a"}],"content":"冻结原文","version":"v1"}}`, "present"},
	} {
		atom := entityAtom(json.RawMessage(test.input))
		if atom.Status != test.status {
			t.Fatalf("atom=%+v", atom)
		}
		if atom.Status == "present" && atom.Value.Source["form"] != "diff" {
			t.Fatal("missing diff identity")
		}
	}
}

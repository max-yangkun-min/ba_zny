package serverapi

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAttachmentAtomFreezesMessageScope(t *testing.T) {
	input := json.RawMessage(`{"client_request_id":"request1","context_attachments":[{"id":"a","label":"报告","content":"原始摘要","data":{"status":"succeeded"}},{"id":"b","label":"第二份","content":"完整结果"}]}`)
	atom := attachmentAtom(input)
	if atom.Status != "present" || atom.InjectionPolicy != "once" || atom.Value.Source["key"] != "request1" || !strings.Contains(atom.Value.Content.(string), "完整结果") {
		t.Fatalf("wrong atom: %+v", atom)
	}
	if !strings.Contains(atom.Name, "request1") {
		t.Fatal("contribution must be scoped to the request")
	}
	if atom.Value.Source["kind"] != "application-attachments" {
		t.Fatal("application data turned into another source")
	}
	if next := attachmentAtom(json.RawMessage(`{"message":"next"}`)); next.Status != "absent" || next.Name == atom.Name {
		t.Fatal("next plain message removes or repeats prior receipt")
	}
	if got := attachmentAtom(input); got.Value.Source["version"] != atom.Value.Source["version"] {
		t.Fatal("same snapshot changed identity")
	}
}

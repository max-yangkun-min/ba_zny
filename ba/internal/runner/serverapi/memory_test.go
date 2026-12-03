package serverapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCompleteAtomsRecallsMemoryWithoutPluginGateway(t *testing.T) {
	var requests atomic.Int32
	var unavailable atomic.Bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/runner/memory-recall" {
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		var input map[string]any
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input["user_id"] != "u" || input["query"] != "财务月报" || input["biz_role_owner"] != "s/finance" || input["min_score"] != 0.44 {
			t.Errorf("invalid recall request: %+v %v", input, err)
		}
		if unavailable.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, `{"text":"","hit_ids":[3,7]}`)
	}))
	t.Cleanup(s.Close)
	client, err := New(s.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	prior := &ContextValue{Content: "previous"}
	input := &memoryRecallInput{Query: "财务月报", Role: "s/finance", MinScore: 0.44, Prior: prior}
	collect := func(frozen bool) Atom {
		t.Helper()
		memory := Atom{Name: "memory", Order: 560, Status: "present", Value: prior}
		result, err := client.completeAtoms(context.Background(), Lookup{UserID: "u"}, []Atom{memory}, frozen, nil, nil, nil, input)
		if err != nil || result[0].Order != 560 {
			t.Fatalf("atoms=%v err=%v", result, err)
		}
		return result[0]
	}
	if atom := collect(false); atom.Status != "present" || !strings.Contains(atom.Value.Content.(string), "未召回相关资料。") || !slices.Equal(atom.MemoryHitIDs, []int64{3, 7}) {
		t.Fatalf("unexpected present atom: %+v", atom)
	}
	unavailable.Store(true)
	if atom := collect(false); atom.Status != "unavailable" || atom.ErrorCode != "memory-recall-failed" || atom.RetainedValue != prior || len(atom.MemoryHitIDs) != 0 {
		t.Fatalf("unexpected unavailable atom: %+v", atom)
	}
	if atom := collect(true); atom.Value != prior || requests.Load() != 2 {
		t.Fatalf("frozen recall called: %+v", atom)
	}
}

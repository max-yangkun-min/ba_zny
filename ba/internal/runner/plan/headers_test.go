package plan

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPlanReviewKeepsRootAttributionAndOwnCallRole(t *testing.T) {
	calls := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		for key, want := range map[string]string{"X-Session-ID": "s1", "X-Eval-Session-ID": "s1", "X-Eval-Agent-ID": "main", "X-Eval-Agent-Kind": "main", "X-Eval-Call-Role": "meta:plan", "X-User-ID": "alice", "X-Plan": "yes"} {
			if r.Header.Get(key) != want {
				t.Errorf("%s=%s want=%s", key, r.Header.Get(key), want)
			}
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"no updates\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer endpoint.Close()
	identity := llm.CallIdentity{SessionID: "s1", UserID: "alice", RunID: "run-1", Source: "sdk", LoopName: "root", CallRole: "main"}
	ctx := llm.WithCallIdentity(context.Background(), identity)
	files := &memoryPlan{content: []byte("title: T\nobjective: O\nsteps:\n- id: '1'\n  label: L\n")}
	_, err := Review(ctx, files, llm.New(), serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "plan"}}, serverapi.Credential{PlanLLMAPIBase: endpoint.URL, PlanLLMHeaders: map[string]string{"X-Eval-Call-Role": "wrong", "X-Plan": "yes"}}, nil)
	if err != nil || calls != 1 {
		t.Fatalf("calls=%d error=%v", calls, err)
	}
	if llm.CallIdentityFromContext(ctx) != identity {
		t.Fatal("plan review changed root identity")
	}
}

package actiongate

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestListKeepsAllActiveApprovalsBeyondBoundedHistory(t *testing.T) {
	s := fixture(t)
	s.CipherKey = []byte(strings.Repeat("k", 32))
	ctx := context.Background()
	active := map[string]bool{}
	for i := 0; i < 203; i++ {
		call := Call{Owner: "owner", Session: "session", Request: "request", Execution: "run", ToolCall: fmt.Sprintf("call-%d", i), Adapter: "connector", Source: "mail", Tool: "message_send"}
		a, err := s.propose(ctx, call, time.Unix(int64(i+1), 0))
		if err != nil {
			t.Fatal(err)
		}
		state := "succeeded"
		if i < 3 {
			state = []string{"pending", "approved", "executing"}[i]
			active[a.ID] = true
		}
		if _, err = s.DB.Exec("UPDATE connector_approvals SET state=? WHERE id=?", state, a.ID); err != nil {
			t.Fatal(err)
		}
	}
	foreign, err := s.propose(ctx, Call{Owner: "other", Session: "session", ToolCall: "other", Adapter: "connector", Source: "mail", Tool: "message_send"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	for _, session := range []string{"", "session"} {
		rows, err := s.List(ctx, "owner", session)
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 203 {
			t.Fatalf("list dropped old active approvals: %d", len(rows))
		}
		found := map[string]bool{}
		for _, a := range rows {
			found[a.ID] = true
			if a.ID == foreign.ID {
				t.Fatal("other owner's approval leaked")
			}
		}
		for id := range active {
			if !found[id] {
				t.Fatal("missing active", id)
			}
		}
	}
	rows, err := s.List(ctx, "owner", "another-session")
	if err != nil || len(rows) != 0 {
		t.Fatalf("session scope: %v %v", rows, err)
	}
}

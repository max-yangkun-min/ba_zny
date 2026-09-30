package runner

import (
	"context"
	"fmt"
	"testing"
)

func TestPendingCommandSessionsSkipsEmptyStreamsAndScansPages(t *testing.T) {
	r, done := redisFixture(t)
	defer done()
	ctx := context.Background()
	for i := 0; i < 105; i++ {
		if _, err := r.SendCommand(ctx, fmt.Sprintf("s%03d", i), Command{ID: "pending", Kind: "StopRun"}); err != nil {
			t.Fatal(err)
		}
	}
	id, err := r.SendCommand(ctx, "empty", Command{ID: "done", Kind: "AppendRecord"})
	if err != nil {
		t.Fatal(err)
	}
	if err = r.AckCommand(ctx, "empty", id); err != nil {
		t.Fatal(err)
	}
	if err = r.Client.Set(ctx, leaseKey("other"), "owner", 0).Err(); err != nil {
		t.Fatal(err)
	}
	ids, err := r.PendingCommandSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 105 || ids[0] != "s000" || ids[104] != "s104" {
		t.Fatalf("candidates=%v", ids)
	}
}

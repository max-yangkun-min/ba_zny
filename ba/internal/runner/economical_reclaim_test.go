package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/redis/go-redis/v9"
)

func TestEconomicalOwnerSIGKILLHelper(t *testing.T) {
	if os.Getenv("BA_ECONOMICAL_OWNER_HELPER") != "1" {
		return
	}
	queue := NewRedisClient(redis.Options{Addr: os.Getenv("BLADE_REPLAY_REDIS_ADDR")})
	ctx := context.Background()
	claims, err := queue.ClaimNew(ctx, "economical-lost", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim=%v err=%v", claims, err)
	}
	owned, err := queue.StartClaim(ctx, os.Getenv("BA_ECONOMICAL_WORKSPACE"), "economical-lost", 2, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"alice","start_reason":"manual-compaction"}`))
	if err != nil || owned == nil {
		t.Fatalf("owner=%v err=%v", owned, err)
	}
	fmt.Println("ECONOMICAL_OWNER_READY")
	select {}
}

// This process test uses a dedicated real Redis and its real registry expiry,
// then XCLAIM. It neither fast-forwards a fake clock nor clears a live owner.
func TestEconomicalSIGKILLReclaimsToOneInterruptedTerminal(t *testing.T) {
	address := os.Getenv("BLADE_REPLAY_REDIS_ADDR")
	if address == "" {
		t.Skip("dedicated real Redis required")
	}
	queue := NewRedisClient(redis.Options{Addr: address})
	defer queue.Client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	defer cancel()
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace, _ := historyFixture(t)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	header, err := writer.Append(ctx, sessions.Entry{Kind: "session_header", ID: "s1"})
	if err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := EconomicalCompactionRequest("s1", "alice", "crash-proof", header.LogSeq)
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestEconomicalOwnerSIGKILLHelper$")
	command.Env = append(os.Environ(), "BA_ECONOMICAL_OWNER_HELPER=1", "BA_ECONOMICAL_WORKSPACE="+workspace)
	out, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	command.Stderr = os.Stderr
	if err = command.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if command.ProcessState == nil {
			_ = command.Process.Kill()
			_ = command.Wait()
		}
	}()
	ready := make(chan bool, 1)
	go func() {
		scan := bufio.NewScanner(out)
		for scan.Scan() {
			if scan.Text() == "ECONOMICAL_OWNER_READY" {
				ready <- true
				return
			}
		}
		ready <- false
	}()
	select {
	case ok := <-ready:
		if !ok {
			t.Fatal("helper did not own history")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	pending, err := queue.Client.XPending(ctx, defaultPendingRuns, runnerGroup).Result()
	if err != nil || pending.Count != 1 {
		t.Fatalf("maintenance ACKed before terminal: %+v %v", pending, err)
	}
	if stolen, err := queue.ClaimStale(ctx, "economical-recovery", 0, 10); err != nil || len(stolen) != 0 {
		t.Fatalf("live owner was reclaimed: %+v %v", stolen, err)
	}
	if err = command.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = command.Wait()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		alive, err := queue.RunnerAlive(ctx, "economical-lost")
		if err != nil {
			t.Fatal(err)
		}
		if !alive {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
	reclaimed, err := queue.ClaimStale(ctx, "economical-recovery", 30*time.Second, 10)
	if err != nil || len(reclaimed) != 1 || !reclaimed[0].Reclaimed {
		t.Fatalf("actual XCLAIM=%+v %v", reclaimed, err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "economical-recovery", 2, reclaimed[0], nil)
	if err != nil || handle != nil {
		t.Fatalf("summary restarted instead of interrupted: %+v %v", handle, err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	starts, ends := 0, 0
	for _, entry := range history.Entries {
		var id string
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if id != request.RunID {
			continue
		}
		if entry.Kind == "run_start" {
			starts++
		}
		if entry.Kind == "run_end" {
			ends++
			var status string
			_ = json.Unmarshal(entry.Extra["status"], &status)
			if status != "interrupted" || string(entry.Extra["economical_compaction"]) != "true" {
				t.Fatalf("wrong terminal: %+v", entry)
			}
		}
	}
	if starts != 1 || ends != 1 {
		t.Fatalf("starts=%d ends=%d", starts, ends)
	}
	pending, err = queue.Client.XPending(ctx, defaultPendingRuns, runnerGroup).Result()
	if err != nil || pending.Count != 0 {
		t.Fatalf("terminal did not ACK: %+v %v", pending, err)
	}
	next := RunRequest{SessionID: "s1", UserID: "alice", RunID: "after-crash", Kind: "start", Input: &ChatInput{Message: json.RawMessage(`"next input"`), ClientRequestID: "after-crash-request"}}
	if _, err = queue.SubmitRun(ctx, next); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "economical-recovery", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("next claim: %+v %v", claims, err)
	}
	handle, err = queue.StartClaim(ctx, workspace, "economical-recovery", 2, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"alice"}`))
	if err != nil || handle == nil {
		t.Fatalf("next owner: %+v %v", handle, err)
	}
	if _, err = handle.Append(ctx, sessions.Entry{Kind: "message", ID: "after-crash-user", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"next input"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"after-crash-request"`), "input_run_id": json.RawMessage(`"after-crash"`)}}); err != nil {
		t.Fatal(err)
	}
	if err = handle.End(ctx, "completed", "completed"); err != nil {
		t.Fatal(err)
	}
	evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", "after-crash-request")
	if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "after-crash" {
		t.Fatalf("next input: %+v %v", evidence, err)
	}
	t.Logf("SIGKILL -> real registry expiry -> XCLAIM -> one interrupted maintenance terminal; next request consumed by %s", evidence.ExecutionID)
}

func TestEconomicalCloseWithoutTerminalKeepsPendingClaim(t *testing.T) {
	queue, done := redisFixture(t)
	defer done()
	workspace, _ := historyFixture(t)
	ctx := context.Background()
	request := EconomicalCompactionRequest("s1", "alice", "not-ended", 0)
	if _, err := queue.SubmitRun(ctx, request); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "unfinished", 1)
	if err != nil || len(claims) != 1 {
		t.Fatal(err)
	}
	handle, err := queue.StartClaim(ctx, workspace, "unfinished", 2, claims[0], json.RawMessage(`{"start_reason":"manual-compaction"}`))
	if err != nil || handle == nil {
		t.Fatal(err)
	}
	if err = handle.Close(ctx); err != nil {
		t.Fatal(err)
	}
	pending, err := queue.Client.XPending(ctx, defaultPendingRuns, runnerGroup).Result()
	if err != nil || pending.Count != 1 {
		t.Fatalf("Close discarded unfinished maintenance: %+v %v", pending, err)
	}
}

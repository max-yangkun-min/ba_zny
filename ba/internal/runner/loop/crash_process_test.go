package loop

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/redis/go-redis/v9"
)

func TestRecoveryKilledOwnerHelper(t *testing.T) {
	if os.Getenv("BA_RECOVERY_PROCESS_HELPER") != "1" {
		return
	}
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: os.Getenv("BA_RECOVERY_REDIS")})}
	ctx := context.Background()
	claims, err := queue.ClaimNew(ctx, "killed-owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claim: %v", err)
	}
	owned, err := queue.StartClaim(ctx, os.Getenv("BA_RECOVERY_WORKSPACE"), "killed-owner", 2, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"alice","model":"test"}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = appendLoopMessage(ctx, owned, "root", "user-1", map[string]any{"role": "assistant", "content": "finished before process crash"}); err != nil {
		t.Fatal(err)
	}
	fmt.Println("OWNER_READY")
	select {}
}

func TestRecoveryAfterSIGKILLReleasesHistoryAndFinishesOnce(t *testing.T) {
	if testing.Short() {
		t.Skip("process lifecycle test")
	}
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "process-crash", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRecoveryKilledOwnerHelper$")
	cmd.Env = append(os.Environ(), "BA_RECOVERY_PROCESS_HELPER=1", "BA_RECOVERY_WORKSPACE="+workspace, "BA_RECOVERY_REDIS="+queue.Client.(*redis.Client).Options().Addr)
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill() }()
	ready := make(chan bool, 1)
	go func() {
		scanner := bufio.NewScanner(output)
		for scanner.Scan() {
			if scanner.Text() == "OWNER_READY" {
				ready <- true
				return
			}
		}
		ready <- false
	}()
	select {
	case ok := <-ready:
		if !ok {
			t.Fatal("helper did not acquire history")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if writer, lockErr := sessions.OpenWriter(workspace, "s1", nil); !errors.Is(lockErr, sessions.ErrHistoryBusy) {
		if writer != nil {
			_ = writer.Close()
		}
		t.Fatalf("second process acquired live owner's history: %v", lockErr)
	}
	if err = cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err = cmd.Wait(); err == nil {
		t.Fatal("helper was not killed")
	}
	// Advance the real production heartbeat condition without waiting for its TTL.
	if err = queue.Client.Del(ctx, "runner:{killed-owner}").Err(); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	request, err := runner.RecoveryRequest(history)
	if err != nil {
		t.Fatal(err)
	}
	recovery := claimChildRun(t, queue, request)
	calls := 0
	engine.Model = steerTestModel(func(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
		calls++
		return llm.Message{}, fmt.Errorf("completed response was repeated")
	})
	if err = engine.Run(ctx, recovery); err != nil {
		t.Fatal(err)
	}
	history, err = sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, entry := range history.Entries {
		counts[entry.Kind]++
	}
	if calls != 0 || counts["run_start"] != 1 || counts["run_end"] != 1 || counts["run_recovered"] != 1 {
		t.Fatalf("bad recovery: calls=%d history=%v", calls, counts)
	}
	owner, err := queue.LeaseOwner(ctx, "s1")
	if err != nil || owner != "" {
		t.Fatalf("owner retained: %q %v", owner, err)
	}
}

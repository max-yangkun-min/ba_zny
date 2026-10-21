package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func TestRunnerOrphanOwnerProcessHelper(t *testing.T) {
	if os.Getenv("BA_ORPHAN_OWNER_HELPER") != "1" {
		return
	}
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: os.Getenv("BA_ORPHAN_REDIS")})}
	ctx := context.Background()
	claims, err := queue.ClaimNew(ctx, "crashed-owner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	owned, err := queue.StartClaim(ctx, os.Getenv("BA_ORPHAN_WORKSPACE"), "crashed-owner", 2, claims[0], json.RawMessage(`{"session_id":"s1","user_id":"alice","branch_tip":""}`))
	if err != nil || owned == nil {
		t.Fatalf("owner=%v err=%v", owned, err)
	}
	fmt.Println("ORPHAN_OWNER_READY")
	select {}
}

func TestRunnerOrphanFirstScanAfterSIGKILL(t *testing.T) {
	if testing.Short() {
		t.Skip("process lifecycle test")
	}
	c, writes := finalizationFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := writes.Queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "recoverable", Kind: "start"}); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRunnerOrphanOwnerProcessHelper$")
	cmd.Env = append(os.Environ(), "BA_ORPHAN_OWNER_HELPER=1", "BA_ORPHAN_WORKSPACE="+c.Workspace, "BA_ORPHAN_REDIS="+writes.Queue.Client.(*redis.Client).Options().Addr)
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	ready := make(chan bool, 1)
	go func() {
		scanner := bufio.NewScanner(output)
		for scanner.Scan() {
			if scanner.Text() == "ORPHAN_OWNER_READY" {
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
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	maintenance := RunnerMaintenance{Consumer: c, Writes: writes}
	now := time.Now()
	if n, err := maintenance.DetectOrphans(ctx, now); err != nil || n != 0 || len(pendingQueueRuns(t, writes.Queue)) != 0 {
		t.Fatalf("maintenance entered a live owner's history: n=%d err=%v", n, err)
	}
	if err = cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err = cmd.Wait(); err == nil {
		t.Fatal("helper was not killed")
	}
	// Expire the crashed instance's heartbeat without waiting for its TTL.
	if err = writes.Queue.Client.Del(ctx, "runner:{crashed-owner}").Err(); err != nil {
		t.Fatal(err)
	}
	if _, err = writes.Queue.SendCommand(ctx, "s1", runner.Command{ID: "stop-after-crash", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"recoverable"}`)}); err != nil {
		t.Fatal(err)
	}
	if n, err := maintenance.DetectOrphans(ctx, now); err != nil || n != 1 {
		t.Fatalf("first scan after process death did not recover: n=%d err=%v", n, err)
	}
	// A maintenance restart may send a duplicate, which the real runner must acknowledge safely.
	restarted := RunnerMaintenance{Consumer: c, Writes: writes}
	if n, err := restarted.DetectOrphans(ctx, now); err != nil || n != 1 {
		t.Fatalf("first scan after maintenance restart: n=%d err=%v", n, err)
	}
	finishOrphanStopOnce(t, c, writes)
}

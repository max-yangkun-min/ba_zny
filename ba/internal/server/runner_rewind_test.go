package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/redis/go-redis/v9"
)

func TestRewindRequestsCompactionCancelBeforeTruncate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "root", Message: json.RawMessage(`{"role":"user","content":"old"}`)}); err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"session_id":"s1"}`))
	if _, err = writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "later", ParentID: "root", Message: json.RawMessage(`{"role":"assistant","content":"later"}`)}); err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	defer queue.Client.Close()
	done := make(chan error, 1)
	go func() {
		_, err := RewindRunnerSession(ctx, workspace, queue, "s1", "root")
		done <- err
	}()
	var commands []redis.XMessage
	for len(commands) == 0 && ctx.Err() == nil {
		commands, _ = queue.Client.XRange(ctx, "sess:{s1}:cmd", "-", "+").Result()
		if len(commands) == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if len(commands) != 1 {
		t.Fatal("rewind did not send cancellation before waiting for the history lock")
	}
	var command runner.Command
	if err := json.Unmarshal([]byte(commands[0].Values["payload"].(string)), &command); err != nil || command.Kind != "Truncate" || !strings.Contains(string(command.Payload), `"target_id":"root"`) {
		t.Fatalf("command=%+v err=%v", command, err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || history.ActiveBranch != "root" {
		t.Fatalf("history=%+v err=%v", history, err)
	}
}

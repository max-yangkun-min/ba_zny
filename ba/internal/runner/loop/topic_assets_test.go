package loop

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type changingTopicAssetServer struct {
	fakeServer
	contextCalls int
	latest       string
	lookups      []runner.ChatInput
}

func (s *changingTopicAssetServer) GetRunSpec(ctx context.Context, lookup serverapi.Lookup) (serverapi.RunSpec, error) {
	spec, err := s.fakeServer.GetRunSpec(ctx, lookup)
	s.latest = "asset changed after authorization"
	return spec, err
}
func (s *changingTopicAssetServer) LoadContextAtoms(_ context.Context, lookup serverapi.Lookup) ([]serverapi.Atom, error) {
	var input runner.ChatInput
	if err := json.Unmarshal(lookup.Input, &input); err != nil {
		return nil, err
	}
	s.lookups = append(s.lookups, input)
	content := s.latest
	var note struct {
		Content string `json:"content"`
	}
	if len(input.TopicAssetNote) > 0 && string(input.TopicAssetNote) != "null" {
		if err := json.Unmarshal(input.TopicAssetNote, &note); err != nil {
			return nil, err
		}
		content = note.Content
	}
	s.contextCalls++
	s.latest = fmt.Sprintf("asset changed before context reload %d", s.contextCalls)
	return []serverapi.Atom{{Name: "topic-asset-references", Order: 346, Status: "present", UpdateFormat: "diff", Value: &serverapi.ContextValue{
		Content: content, Source: map[string]any{"kind": "topic-assets", "form": "snapshot", "key": "topic-asset-references", "version": 1}, Display: map[string]any{},
	}}}, nil
}

func TestTopicAssetSelectionStaysFrozenAfterCompaction(t *testing.T) {
	ctx := context.Background()
	redisServer, err := miniredis.Run()
	if err != nil {
		t.Fatal(err)
	}
	defer redisServer.Close()
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	defer client.Close()
	queue := runner.Redis{Client: client}
	if err = queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	for _, name := range []string{".blade/history", "workspace"} {
		if err = os.MkdirAll(filepath.Join(workspace, "s1", name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range []sessions.Entry{
		{Kind: "message", ID: "old-user", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"old task"}`)},
		{Kind: "message", ID: "old-answer", ParentID: "old-user", LoopName: "root", Message: json.RawMessage(`{"role":"assistant","content":"old answer"}`)},
	} {
		if _, err = writer.Append(ctx, entry); err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	refs := json.RawMessage(`[{"topic_id":"topic","path":"report.txt"}]`)
	note := json.RawMessage(`{"refs":[{"topic_id":"topic","path":"report.txt"}],"content":"frozen asset metadata"}`)
	input := &runner.ChatInput{Message: json.RawMessage(`"new task"`), StartReason: "user", ClientRequestID: "request-1", TopicAssetRefs: refs}
	if _, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "run-1", Kind: "start", Input: input}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatal(claims, err)
	}
	remote := &changingTopicAssetServer{fakeServer: fakeServer{spec: serverapi.RunSpec{
		SessionID: "s1", UserID: "alice", Message: input.Message, Provider: serverapi.Provider{Model: "model", ContextWindow: 128000}, CompactionRatio: 0.75,
		TopicAssetRefs: refs, TopicAssetNote: note, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","topic_asset_note":{"refs":[{"topic_id":"topic","path":"report.txt"}],"content":"frozen asset metadata"}}`), MaxTurns: 2,
	}}}
	model := &overflowThenSummaryModel{}
	engine := Engine{Redis: queue, Server: remote, Model: model, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return resultTool{}, nil
	}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 1}
	if err = engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if remote.contextCalls != 1 || model.summaryCalls != 1 {
		t.Fatalf("context=%d compaction=%d", remote.contextCalls, model.summaryCalls)
	}
	for _, lookup := range remote.lookups {
		if string(lookup.TopicAssetNote) != string(note) || string(lookup.TopicAssetRefs) != string(refs) || lookup.StartReason != "user" || lookup.ClientRequestID != "request-1" {
			t.Fatalf("lost snapshot or input scope: %+v", lookup)
		}
	}
	retry, _ := json.Marshal(model.retry)
	if !strings.Contains(string(retry), "frozen asset metadata") || strings.Contains(string(retry), "asset changed") {
		t.Fatalf("re-resolved after compaction: %s", retry)
	}
	if len(input.TopicAssetNote) > 0 {
		t.Fatal("mutated original new-message input")
	}
}

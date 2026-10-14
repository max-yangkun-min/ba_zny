package server

import (
	"context"
	"database/sql"
	"io"
	"testing"
	"time"

	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	_ "modernc.org/sqlite"
)

type fallbackExecClient struct {
	bsspb.ExecServiceClient
	started *bsspb.StartRequest
}

func (f *fallbackExecClient) RunCommand(context.Context, *bsspb.RunCommandRequest, ...grpc.CallOption) (*bsspb.RunCommandResponse, error) {
	return &bsspb.RunCommandResponse{DaemonAvailable: false}, nil
}

func (f *fallbackExecClient) Start(_ context.Context, req *bsspb.StartRequest, _ ...grpc.CallOption) (*bsspb.StartResponse, error) {
	f.started = req
	return &bsspb.StartResponse{ExecId: "exec-1"}, nil
}

func (f *fallbackExecClient) Attach(context.Context, *bsspb.AttachRequest, ...grpc.CallOption) (grpc.ServerStreamingClient[bsspb.ExecOutputChunk], error) {
	return &fallbackAttachStream{chunks: []*bsspb.ExecOutputChunk{
		{Stdout: []byte("/root\t/root/workspace")},
		{Closed: true, ExitCode: 0},
	}}, nil
}

func (f *fallbackExecClient) Signal(context.Context, *bsspb.SignalRequest, ...grpc.CallOption) (*bsspb.SignalResponse, error) {
	return &bsspb.SignalResponse{}, nil
}

type fallbackAttachStream struct {
	grpc.ServerStreamingClient[bsspb.ExecOutputChunk]
	chunks []*bsspb.ExecOutputChunk
}

func (s *fallbackAttachStream) Recv() (*bsspb.ExecOutputChunk, error) {
	if len(s.chunks) == 0 {
		return nil, io.EOF
	}
	chunk := s.chunks[0]
	s.chunks = s.chunks[1:]
	return chunk, nil
}

func TestResolveBSSSandboxUserIDUsesOAuthSubject(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec(`CREATE TABLE oauth_accounts(user_id TEXT, provider TEXT, provider_user_id TEXT);
		INSERT INTO oauth_accounts VALUES ('local-user', 'casdoor', 'oauth-subject');`); err != nil {
		t.Fatal(err)
	}

	got, err := resolveBSSSandboxUserID(context.Background(), database, false, "local-user")
	if err != nil || got != "oauth-subject" {
		t.Fatalf("resolveBSSSandboxUserID()=(%q,%v), want OAuth subject", got, err)
	}
}

func TestResolveBSSSandboxUserIDKeepsAnonymousIdentity(t *testing.T) {
	got, err := resolveBSSSandboxUserID(context.Background(), nil, false, "anonymous-123e4567-e89b-42d3-a456-426614174000")
	if err != nil || got != "anonymous-123e4567-e89b-42d3-a456-426614174000" {
		t.Fatalf("resolveBSSSandboxUserID()=(%q,%v), want unchanged anonymous identity", got, err)
	}
}

func TestBSSWorkspaceFilesScopesSharedViewerToSessionRoot(t *testing.T) {
	delegate := &bssWorkspaceFiles{root: "/root/workspace/project", ownerID: "owner", viewerID: "viewer"}
	if got, err := delegate.resolve("notes.txt"); err != nil || got != "/root/workspace/project/notes.txt" {
		t.Fatalf("resolve(relative)=(%q,%v), want file under shared workspace", got, err)
	}
	for _, path := range []string{"/root/private.txt", "/root/workspace/other-project/secrets.txt"} {
		if _, err := delegate.resolve(path); err == nil {
			t.Fatalf("shared viewer path %q unexpectedly accepted", path)
		}
	}
}

func TestBSSWorkspaceFilesOwnerKeepsFullHomeScope(t *testing.T) {
	delegate := &bssWorkspaceFiles{root: "/root/workspace/project", ownerID: "owner", viewerID: "owner"}
	if got := delegate.confinementRoot(); got != "/root" {
		t.Fatalf("owner confinement root = %q, want /root", got)
	}
	if got, err := delegate.resolve("/root/.config/settings.json"); err != nil || got != "/root/.config/settings.json" {
		t.Fatalf("owner home path = (%q, %v), want full home access", got, err)
	}
}

func TestBSSWorkspaceFilesSharedViewerUsesSessionScope(t *testing.T) {
	delegate := &bssWorkspaceFiles{root: "/root/workspace/project", ownerID: "owner", viewerID: "viewer"}
	if got := delegate.confinementRoot(); got != delegate.root {
		t.Fatalf("shared viewer confinement root = %q, want %q", got, delegate.root)
	}
}

func TestBSSWorkspaceFilesRunCommandFallsBackWhenDaemonUnavailable(t *testing.T) {
	exec := &fallbackExecClient{}
	files := &bssWorkspaceFiles{exec: exec, containerID: "container-1"}
	output, exitCode, err := files.runCommand(context.Background(), "printf safe", 5*time.Second)
	if err != nil || exitCode != 0 || output != "/root\t/root/workspace" {
		t.Fatalf("runCommand()=(%q,%d,%v), want fallback output", output, exitCode, err)
	}
	if exec.started == nil || exec.started.GetContainerId() != "container-1" {
		t.Fatalf("fallback Start request = %#v", exec.started)
	}
}

package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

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

type coldFileLifecycle struct {
	bsspb.LifecycleServiceClient
	creates, starts int
	missingAssets   bool
}

func (l *coldFileLifecycle) EnsureCreated(context.Context, *bsspb.EnsureRunningRequest, ...grpc.CallOption) (*bsspb.EnsureRunningResponse, error) {
	l.creates++
	if l.missingAssets && l.creates == 1 {
		return nil, status.Error(codes.FailedPrecondition, "sandbox_assets_not_ready")
	}
	return &bsspb.EnsureRunningResponse{ContainerId: "cold-files"}, nil
}
func (l *coldFileLifecycle) EnsureRunning(context.Context, *bsspb.EnsureRunningRequest, ...grpc.CallOption) (*bsspb.EnsureRunningResponse, error) {
	l.starts++
	return nil, fmt.Errorf("file listing must not start sandbox")
}

type coldFileClient struct{ bsspb.FileServiceClient }

func (*coldFileClient) Stat(_ context.Context, req *bsspb.StatRequest, _ ...grpc.CallOption) (*bsspb.StatResponse, error) {
	if req.ContainerId != "cold-files" || req.WorkspaceRoot != "/root/project" {
		return nil, fmt.Errorf("lost file scope: %+v", req)
	}
	return &bsspb.StatResponse{Exists: true, IsDir: true}, nil
}
func (*coldFileClient) List(_ context.Context, req *bsspb.ListRequest, _ ...grpc.CallOption) (*bsspb.ListResponse, error) {
	return &bsspb.ListResponse{Entries: []*bsspb.FileEntry{{Name: "result.md", Tags: []string{"财务", "AI 生成"}}}}, nil
}
func TestBSSFileListingPreparesIdentityWithoutRunningCommands(t *testing.T) {
	lifecycle := &coldFileLifecycle{}
	files := &bssWorkspaceFiles{lifecycle: lifecycle, client: &coldFileClient{}, root: "/root/project", ownerID: "alice", viewerID: "bob", userID: "oauth-subject"}
	result, err := files.ListDir(context.Background(), ".")
	if err != nil || len(result) != 1 || strings.Join(result[0].Tags, ",") != "财务,AI 生成" || lifecycle.creates != 1 || lifecycle.starts != 0 {
		t.Fatalf("cold listing=%+v create=%d start=%d err=%v", result, lifecycle.creates, lifecycle.starts, err)
	}
}

func TestColdFilesPublishMissingBindSourcesWithoutStartingSandbox(t *testing.T) {
	lifecycle := &coldFileLifecycle{missingAssets: true}
	publications := 0
	files := &bssWorkspaceFiles{lifecycle: lifecycle, client: &coldFileClient{}, root: "/root/project", ownerID: "alice", viewerID: "bob", userID: "oauth-subject", prepareAssets: func(context.Context) error { publications++; return nil }}
	if _, err := files.ListDir(context.Background(), "."); err != nil {
		t.Fatal(err)
	}
	if lifecycle.creates != 2 || publications != 1 || lifecycle.starts != 0 {
		t.Fatalf("create=%d publish=%d start=%d", lifecycle.creates, publications, lifecycle.starts)
	}
}

type hiddenFileClient struct{ coldFileClient }

func (*hiddenFileClient) List(context.Context, *bsspb.ListRequest, ...grpc.CallOption) (*bsspb.ListResponse, error) {
	return &bsspb.ListResponse{Entries: []*bsspb.FileEntry{{Name: "result.md"}, {Name: ".env"}, {Name: ".git", IsDir: true}, {Name: ".blade", IsDir: true}}}, nil
}

func TestBSSListingHonorsHiddenFlagAndKeepsMetadataPrivate(t *testing.T) {
	files := &bssWorkspaceFiles{lifecycle: &coldFileLifecycle{}, client: &hiddenFileClient{}, root: "/root/project", ownerID: "alice", viewerID: "bob", userID: "oauth-subject"}
	for _, show := range []bool{false, true} {
		items, err := files.ListDirWithHidden(context.Background(), ".", show)
		if err != nil {
			t.Fatal(err)
		}
		names := map[string]bool{}
		for _, item := range items {
			names[item.Name] = true
		}
		if !names["result.md"] || names[".env"] != show || names[".git"] != show || names[".blade"] {
			t.Fatalf("show=%v names=%v", show, names)
		}
	}
}

type blockedAssetFileClient struct {
	coldFileClient
	calls int
}

func (c *blockedAssetFileClient) Stat(context.Context, *bsspb.StatRequest, ...grpc.CallOption) (*bsspb.StatResponse, error) {
	c.calls++
	return nil, errors.New("must not access files before assets are prepared")
}
func (c *blockedAssetFileClient) List(context.Context, *bsspb.ListRequest, ...grpc.CallOption) (*bsspb.ListResponse, error) {
	c.calls++
	return nil, errors.New("must not access files before assets are prepared")
}
func TestColdFilePreparationFailureDoesNotRetryOrAccessFiles(t *testing.T) {
	lifecycle := &coldFileLifecycle{missingAssets: true}
	client := &blockedAssetFileClient{}
	changed := errors.New("placement changed; retry entire file operation")
	publications := 0
	files := &bssWorkspaceFiles{lifecycle: lifecycle, client: client, root: "/root/project", ownerID: "alice", viewerID: "alice", userID: "oauth-subject", prepareAssets: func(context.Context) error { publications++; return changed }}
	_, err := files.ListDir(context.Background(), ".")
	if !errors.Is(err, changed) || lifecycle.creates != 1 || lifecycle.starts != 0 || publications != 1 || client.calls != 0 {
		t.Fatalf("preparation failure escaped its boundary: creates=%d starts=%d publishes=%d files=%d err=%v", lifecycle.creates, lifecycle.starts, publications, client.calls, err)
	}
}

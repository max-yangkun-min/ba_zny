//go:build integration

package server

import (
	"context"
	"io"
	"os"
	"path"
	"strings"
	"testing"
	"time"

	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func TestLiveBSSWorkspaceList(t *testing.T) {
	target, token := os.Getenv("BSS_LIVE_TARGET"), os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN")
	container, root := os.Getenv("BSS_LIVE_CONTAINER"), os.Getenv("BSS_LIVE_ROOT")
	if target == "" || token == "" || container == "" || root == "" {
		t.Skip("live BSS environment not supplied")
	}
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	d := &bssWorkspaceFiles{client: bsspb.NewFileServiceClient(conn), token: token, containerID: container, root: root}
	items, err := d.ListDir(context.Background(), ".")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) == 0 {
		t.Fatal("live workspace unexpectedly empty")
	}
}

func TestLiveBSSWorkspaceMutations(t *testing.T) {
	target, token := os.Getenv("BSS_LIVE_TARGET"), os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN")
	container := os.Getenv("BSS_LIVE_CONTAINER")
	if target == "" || token == "" || container == "" {
		t.Skip("live BSS environment not supplied")
	}
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	client := bsspb.NewFileServiceClient(conn)
	root := path.Join("/root", ".blade-ba-file-probe-"+time.Now().Format("20060102-150405.000000000"))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	d := &bssWorkspaceFiles{client: client, token: token, containerID: container, root: root}
	if _, err := client.Mkdir(d.rpcContext(ctx), &bsspb.MkdirRequest{ContainerId: container, Path: root}); err != nil {
		t.Fatal(err)
	}
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(metadata.AppendToOutgoingContext(context.Background(), "authorization", "Bearer "+token), 5*time.Second)
		defer cleanupCancel()
		_, _ = client.Remove(cleanupCtx, &bsspb.RemoveRequest{ContainerId: container, Path: root})
	}()
	result, err := d.Upload(ctx, ".", []DaemonUpload{{Filename: "hello.txt", RelativePath: "hello.txt", Content: strings.NewReader("hello")}})
	if err != nil || len(result.Uploaded) != 1 {
		t.Fatalf("upload: %#v %v", result, err)
	}
	renamed, err := d.RenamePath(ctx, "hello.txt", "renamed.txt")
	if err != nil || renamed != "renamed.txt" {
		t.Fatalf("rename: %q %v", renamed, err)
	}
	copied, err := d.CopyPath(ctx, "renamed.txt")
	if err != nil || copied != "renamed_copy.txt" {
		t.Fatalf("copy: %q %v", copied, err)
	}
	_, err = client.Move(d.rpcContext(ctx), &bsspb.MoveRequest{
		ContainerId: container, SourcePath: path.Join(root, "renamed.txt"), TargetPath: path.Join(root, copied),
	})
	if status.Code(err) != codes.AlreadyExists {
		t.Fatalf("move collision: %v", err)
	}
	shared, _, err := d.SharePath(ctx, "renamed.txt", "shared.txt", "team")
	if err != nil || shared != ".share/team/shared.txt" {
		t.Fatalf("share: %q %v", shared, err)
	}
	readCtx, cancelRead := context.WithCancel(ctx)
	defer cancelRead()
	file, err := d.OpenFile(readCtx, shared, false)
	if err != nil {
		t.Fatal(err)
	}
	content, err := io.ReadAll(file.Content)
	cancelRead()
	if err != nil || string(content) != "hello" {
		t.Fatalf("shared read: %q %v", content, err)
	}
	if err := d.RemovePath(ctx, copied); err != nil {
		t.Fatal(err)
	}
}

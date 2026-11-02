package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestStagedWritePreservesTagsAndUnrelatedXattrs(t *testing.T) {
	s, owner := stagedServer(t)
	path := filepath.Join(s.home, "tagged")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := unix.Setxattr(path, "user.unrelated", []byte("kept"), 0); err != nil {
		t.Fatal(err)
	}
	tags := []string{"财务", "AI 生成"}
	for _, incoming := range [][]string{tags, nil} {
		p := stagedParams(writeFileParams{Path: path, Tags: incoming}, []byte("new"))
		id := stagedUpload(t, s, owner, p, []byte("new"))
		requireRuntimeOK(t, stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}))
		buffer := make([]byte, 256)
		n, err := unix.Getxattr(path, "user.blade_agent.tags", buffer)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		if err := json.Unmarshal(buffer[:n], &got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, tags) {
			t.Fatalf("tags = %v", got)
		}
		n, err = unix.Getxattr(path, "user.unrelated", buffer)
		if err != nil || string(buffer[:n]) != "kept" {
			t.Fatalf("unrelated xattr = %q, %v", buffer[:max(0, n)], err)
		}
	}
}

func TestStagedWriteCommitOutlivesAbortAndDrainsAtShutdown(t *testing.T) {
	s, owner := stagedServer(t)
	path := filepath.Join(s.home, "blocked-output")
	if err := unix.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	data := []byte("one local write")

	p := stagedParams(writeFileParams{Path: path}, data)

	id := stagedUpload(t, s, owner, p, data)

	committed := make(chan response, 1)
	go func() {
		committed <- stagedRPC(t, s, owner, "commit_file_write", fileWriteChunkParams{FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id}})
		close(committed)
	}()
	t.Cleanup(func() {
		reader, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
		if err == nil {
			defer reader.Close()
			select {
			case <-committed:
			case <-time.After(3 * time.Second):
				t.Error("blocked commit did not unwind")
			}
		}
	})
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.fileWriteMu.Lock()
		active := s.fileWriteActive
		s.fileWriteMu.Unlock()
		if active == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("commit did not start")
		}
		runtime.Gosched()
	}
	s.closeFileWriteOwner(owner)
	requireRuntimeOK(t, stagedRPC(t, s, owner, "abort_file_write", map[string]string{"write_id": id}))
	commandDone, commandCancelled := make(chan struct{}), make(chan struct{})
	close(commandDone)
	s.running = map[string]*runningExecution{"fixture": {cmd: &exec.Cmd{}, done: commandDone, terminationDone: commandCancelled}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	shutdown := make(chan error, 1)
	go func() { shutdown <- s.shutdownRuntimeProcesses(ctx) }()
	for _, initiated := range []<-chan struct{}{commandCancelled} {
		select {
		case <-initiated:
		case <-time.After(3 * time.Second):
			t.Fatal("blocked file commit prevented process cancellation")
		}
	}
	cancel()
	if err := <-shutdown; !errors.Is(err, context.Canceled) {
		t.Fatalf("shutdown did not wait for local commit: %v", err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(file)
	file.Close()
	if err != nil || string(got) != string(data) {
		t.Fatalf("abort interrupted commit: %q %v", got, err)
	}
	requireRuntimeOK(t, <-committed)
	if err := s.shutdownRuntimeProcesses(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestConfinedWriteStoresTagsOnOpenedFile(t *testing.T) {
	s, _ := stagedServer(t)
	name := filepath.Join(s.workspace, "confined-tagged")
	for _, tags := range [][]string{{"财务", "AI 生成"}, nil} {
		written, err := s.writeFileFromReader(writeFileParams{Path: name, Root: s.workspace, AgentAccess: true, Tags: tags}, strings.NewReader("new"), 3)
		if err != nil || !written {
			t.Fatalf("confined write: %v %v", written, err)
		}
		buffer := make([]byte, 256)
		n, err := unix.Getxattr(name, "user.blade_agent.tags", buffer)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		if err := json.Unmarshal(buffer[:n], &got); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, []string{"财务", "AI 生成"}) {
			t.Fatalf("tags=%v", got)
		}
	}
}

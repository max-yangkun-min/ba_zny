package daemon

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func stagedServer(t *testing.T) (*Server, *fileWriteOwner) {
	t.Helper()
	s := lifecycleServer(t)
	t.Cleanup(func() {
		if err := s.shutdownFileWrites(context.Background()); err != nil {
			t.Error(err)
		}
	})
	return s, &fileWriteOwner{}
}

func stagedRPC(t *testing.T, s *Server, owner *fileWriteOwner, method string, params any) response {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return s.dispatch(request{Method: method, Params: raw, writeOwner: owner})
}

func stagedParams(p writeFileParams, data []byte) beginFileWriteParams {
	size, digest := int64(len(data)), sha256.Sum256(data)
	return beginFileWriteParams{BeginFileWriteParams: daemonrpc.BeginFileWriteParams{Path: p.Path, Root: p.Root, AgentAccess: p.AgentAccess, Tags: p.Tags, Size: &size, SHA256: hex.EncodeToString(digest[:])}, Exclusive: p.Exclusive, Mode: p.Mode}
}

func stagedBegin(t *testing.T, s *Server, owner *fileWriteOwner, p beginFileWriteParams) string {
	t.Helper()
	r := stagedRPC(t, s, owner, "begin_file_write", p)
	requireRuntimeOK(t, r)
	return r.Result.(daemonrpc.BeginFileWriteResult).WriteID
}

func stagedChunk(t *testing.T, s *Server, owner *fileWriteOwner, id string, offset int64, data []byte) response {
	t.Helper()
	return stagedRPC(t, s, owner, "write_file_chunk", fileWriteChunkParams{FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id, Offset: &offset, ContentBase64: base64.StdEncoding.EncodeToString(data)}})
}

func stagedUpload(t *testing.T, s *Server, owner *fileWriteOwner, p beginFileWriteParams, data []byte) string {
	t.Helper()
	id := stagedBegin(t, s, owner, p)
	for offset := 0; offset < len(data); offset += maxFileChunkBytes {
		position := int64(offset)
		r := stagedRPC(t, s, owner, "write_file_chunk", fileWriteChunkParams{runtimeScope: p.runtimeScope, FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id, Offset: &position, ContentBase64: base64.StdEncoding.EncodeToString(data[offset:min(offset+maxFileChunkBytes, len(data))])}})
		requireRuntimeOK(t, r)
	}
	return id
}

func TestStagedWriteDefersMutationAndPreservesBytes(t *testing.T) {
	for _, data := range [][]byte{nil, []byte("你好\r\n\xffnew"), bytes.Repeat([]byte("x"), maxFileChunkBytes+1)} {
		t.Run(fmt.Sprint(len(data)), func(t *testing.T) {
			s, owner := stagedServer(t)
			path := filepath.Join(s.home, "目录", "report.txt")
			p := stagedParams(writeFileParams{Path: path, AgentAccess: true}, data)
			id := stagedUpload(t, s, owner, p, data)
			if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
				t.Fatalf("upload created destination parent: %v", err)
			}
			s.fileWriteMu.Lock()
			spool := s.fileWrites[id].file.Name()
			s.fileWriteMu.Unlock()
			info, err := os.Stat(spool)
			if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
				t.Fatalf("spool is not private: %v, %v", info, err)
			}
			r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id, "path": filepath.Join(s.home, "ignored.txt")})
			requireRuntimeOK(t, r)
			got, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(got, data) || !r.Result.(daemonrpc.CommitFileWriteResult).Written {
				t.Fatalf("content=%q err=%v response=%+v", got, err, r)
			}
			if _, err := os.Stat(spool); !os.IsNotExist(err) {
				t.Fatalf("committed spool remains: %v", err)
			}
			if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.Code != "file_write_missing" {
				t.Fatalf("commit replay accepted: %+v", r)
			}
			requireRuntimeOK(t, stagedRPC(t, s, owner, "abort_file_write", map[string]string{"write_id": id}))
		})
	}
}

func TestStagedWriteRejectsMalformedChunks(t *testing.T) {
	for _, test := range []struct {
		name    string
		offset  any
		content string
	}{
		{"duplicate", 0, "Yg=="}, {"gap", 2, "Yg=="}, {"negative", -1, "Yg=="},
		{"missing-offset", nil, "Yg=="}, {"malformed", 1, "not-base64!"},
		{"truncated-base64", 1, "Yg="}, {"empty", 1, ""}, {"overrun", 1, "YmM="},
		{"oversize", 1, base64.StdEncoding.EncodeToString(make([]byte, maxFileChunkBytes+1))},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, owner := stagedServer(t)
			path := filepath.Join(s.home, "existing")
			if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
				t.Fatal(err)
			}
			id := stagedBegin(t, s, owner, stagedParams(writeFileParams{Path: path}, []byte("ab")))
			requireRuntimeOK(t, stagedChunk(t, s, owner, id, 0, []byte("a")))
			r := stagedRPC(t, s, owner, "write_file_chunk", map[string]any{"write_id": id, "offset": test.offset, "content_base64": test.content})
			if r.Code != "bad_params" {
				t.Fatalf("invalid chunk accepted: %+v", r)
			}
			if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.OK {
				t.Fatal("incomplete upload committed")
			}
			got, err := os.ReadFile(path)
			if err != nil || string(got) != "old" {
				t.Fatalf("invalid upload mutated target: %q %v", got, err)
			}
			if len(s.fileWrites) != 0 {
				t.Fatal("failed commit retained spool")
			}
		})
	}
}

func TestStagedWriteRejectsInvalidBeginAndDigest(t *testing.T) {
	s, owner := stagedServer(t)
	for _, p := range []map[string]any{
		{}, {"size": -1, "sha256": strings.Repeat("0", 64)},
		{"size": 0, "sha256": "invalid"}, {"size": 0, "sha256": strings.Repeat("F", 64)},
	} {
		if r := stagedRPC(t, s, owner, "begin_file_write", p); r.Code != "bad_params" {
			t.Fatalf("invalid begin: %+v", r)
		}
	}
	data := []byte("new")
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "bad")}, data)
	if r := stagedRPC(t, s, nil, "begin_file_write", p); r.OK {
		t.Fatal("ownerless begin accepted")
	}
	p.SHA256 = strings.Repeat("0", 64)
	id := stagedUpload(t, s, owner, p, data)
	if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.Code != "bad_params" {
		t.Fatalf("bad digest: %+v", r)
	}
	if _, err := os.Stat(p.Path); !os.IsNotExist(err) {
		t.Fatalf("bad digest created destination: %v", err)
	}
}

func TestStagedWriteOwnershipAbortAndExpiry(t *testing.T) {
	s, owner := stagedServer(t)
	now := time.Unix(1000, 0)
	s.fileWriteNow = func() time.Time { return now }
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "target")}, []byte("ab"))
	id := stagedBegin(t, s, owner, p)
	other := &fileWriteOwner{}
	for _, method := range []string{"write_file_chunk", "commit_file_write", "abort_file_write"} {
		if r := stagedRPC(t, s, other, method, map[string]string{"write_id": id}); r.Code != "file_write_owner" {
			t.Fatalf("foreign %s: %+v", method, r)
		}
	}
	now = now.Add(fileWriteIdleTimeout - time.Second)
	requireRuntimeOK(t, stagedChunk(t, s, owner, id, 0, []byte("a")))
	now = now.Add(2 * time.Second)
	s.expireFileWrite(id) // a timer queued before the successful chunk must not expire it
	if s.fileWrites[id] == nil {
		t.Fatal("chunk failed to refresh inactivity deadline")
	}
	spool := s.fileWrites[id].file.Name()
	now = now.Add(fileWriteIdleTimeout)
	s.expireFileWrite(id)
	if len(s.fileWrites) != 0 {
		t.Fatal("expired upload remains")
	}
	if _, err := os.Stat(spool); !os.IsNotExist(err) {
		t.Fatalf("expired spool remains: %v", err)
	}
	requireRuntimeOK(t, stagedRPC(t, s, owner, "abort_file_write", map[string]string{"write_id": id}))
	id = stagedBegin(t, s, owner, p)
	s.closeFileWriteOwner(owner)
	if len(s.fileWrites) != 0 {
		t.Fatal("closed owner retained upload")
	}
	if r := stagedRPC(t, s, owner, "begin_file_write", p); r.Code != "file_write_closed" {
		t.Fatalf("late begin: %+v", r)
	}
	requireRuntimeOK(t, stagedRPC(t, s, other, "abort_file_write", map[string]string{"write_id": id}))
}

func TestStagedWriteCountBounds(t *testing.T) {
	s, owner := stagedServer(t)
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "target")}, nil)
	for i := 0; i < maxOwnerFileWrites; i++ {
		stagedBegin(t, s, owner, p)
	}
	if r := stagedRPC(t, s, owner, "begin_file_write", p); r.Code != "file_write_limit" {
		t.Fatalf("64-owner limit: %+v", r)
	}
	for i := len(s.fileWrites); i < maxPendingFileWrites; i++ {
		stagedBegin(t, s, &fileWriteOwner{}, p)
	}
	if r := stagedRPC(t, s, &fileWriteOwner{}, "begin_file_write", p); r.Code != "file_write_limit" {
		t.Fatalf("256-server limit: %+v", r)
	}
	if maxFileChunkBytes != 256<<10 || fileWriteIdleTimeout != 5*time.Minute || maxOwnerFileWrites != 64 || maxPendingFileWrites != 256 {
		t.Fatal("review documented upload bounds before changing them")
	}
}

func TestStagedWriteRuntimeFenceAndShutdown(t *testing.T) {
	s, owner := stagedServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "write-session", 1, "open"))
	p := stagedParams(writeFileParams{Path: filepath.Join(s.runtimeRoot("write-session"), "asset")}, []byte("x"))
	if r := stagedRPC(t, s, owner, "begin_file_write", p); r.Code != "runtime_scope_required" {
		t.Fatalf("unscoped runtime upload: %+v", r)
	}
	p.runtimeScope = runtimeScope{"write-session", 1}
	id := stagedUpload(t, s, owner, p, []byte("x"))
	requireRuntimeOK(t, runtimeControl(t, s, "write-session", 2, "close"))
	if len(s.fileWrites) != 0 {
		t.Fatal("fence retained old-generation upload")
	}
	if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.OK {
		t.Fatal("old generation committed")
	}
	p.Path, p.runtimeScope = filepath.Join(s.home, "ordinary"), runtimeScope{}
	stagedBegin(t, s, owner, p)
	dir := s.fileWriteDir
	if err := s.shutdownRuntimeProcesses(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(s.fileWrites) != 0 {
		t.Fatal("shutdown retained upload")
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("shutdown retained private spool directory: %v", err)
	}
	if r := stagedRPC(t, s, owner, "begin_file_write", p); r.Code != "runtime_stopping" {
		t.Fatalf("begin after shutdown: %+v", r)
	}
	s.resumeAfterConfirmedRollback()
	stagedBegin(t, s, owner, p)
}

func TestStagedWriteChecksScopeOnSharedConnection(t *testing.T) {
	s, owner := stagedServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 1, "open"))
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "ordinary")}, []byte("x"))
	p.runtimeScope = runtimeScope{"session-a", 1}
	id := stagedBegin(t, s, owner, p)
	for _, scope := range []runtimeScope{{}, {"session-b", 1}, {"session-a", 2}} {
		for _, method := range []string{"write_file_chunk", "commit_file_write", "abort_file_write"} {
			r := stagedRPC(t, s, owner, method, fileWriteChunkParams{runtimeScope: scope, FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id}})
			if r.Code != "runtime_scope_mismatch" {
				t.Fatalf("scope %+v method %s: %+v", scope, method, r)
			}
		}
	}
	offset := int64(0)
	requireRuntimeOK(t, stagedRPC(t, s, owner, "write_file_chunk", fileWriteChunkParams{runtimeScope: p.runtimeScope, FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id, Offset: &offset, ContentBase64: "eA=="}}))
	requireRuntimeOK(t, stagedRPC(t, s, owner, "commit_file_write", fileWriteChunkParams{runtimeScope: p.runtimeScope, FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id}}))
	got, err := os.ReadFile(p.Path)
	if err != nil || string(got) != "x" {
		t.Fatalf("correct scope failed: %q %v", got, err)
	}
}

func TestStagedWriteRechecksConfinementAndPreservesLinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires Windows privileges")
	}
	s, owner := stagedServer(t)
	root, outside := filepath.Join(s.home, "project"), t.TempDir()
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outside, "target")
	if err := os.WriteFile(target, []byte("old"), 0o751); err != nil {
		t.Fatal(err)
	}
	link, hard := filepath.Join(s.home, "link"), filepath.Join(outside, "hard")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(target, hard); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(target)
	id := stagedUpload(t, s, owner, stagedParams(writeFileParams{Path: link, AgentAccess: true}, []byte("new")), []byte("new"))
	requireRuntimeOK(t, stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}))
	after, _ := os.Stat(target)
	got, _ := os.ReadFile(hard)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0o751 || string(got) != "new" {
		t.Fatalf("inode/mode/hardlink changed: %v %q", after.Mode(), got)
	}
	if info, _ := os.Lstat(link); info.Mode()&os.ModeSymlink == 0 {
		t.Fatal("ordinary write replaced symlink")
	}
	for _, finalLink := range []bool{false, true} {
		path := filepath.Join(root, fmt.Sprint(finalLink), "PLAN.yaml")
		if finalLink {
			path = filepath.Join(root, "PLAN.yaml")
		}
		p := stagedParams(writeFileParams{Path: path, Root: root}, []byte("denied"))
		id := stagedUpload(t, s, owner, p, []byte("denied"))
		if finalLink {
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		} else if err := os.Symlink(outside, filepath.Dir(path)); err != nil {
			t.Fatal(err)
		}
		if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.OK {
			t.Fatal("late confined symlink accepted")
		}
	}
}

func TestStagedWriteSourceAndDestinationErrors(t *testing.T) {
	s, owner := stagedServer(t)
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "target")}, []byte("x"))
	id := stagedBegin(t, s, owner, p)
	s.fileWrites[id].file.Close() // deterministic disk-write failure, including partial-write cleanup
	if r := stagedChunk(t, s, owner, id, 0, []byte("x")); r.OK {
		t.Fatal("closed spool accepted chunk")
	}
	if len(s.fileWrites) != 0 {
		t.Fatal("failed spool write retained upload")
	}
	id = stagedUpload(t, s, owner, p, []byte("x"))
	s.fileWrites[id].file.Close()
	if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.OK {
		t.Fatal("closed spool committed")
	}
	p.Path = s.home // target open error, not a regular file
	id = stagedUpload(t, s, owner, p, []byte("x"))
	if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.OK {
		t.Fatal("directory committed")
	}
	if len(s.fileWrites) != 0 {
		t.Fatal("failed commit retained upload")
	}
}

func TestStagedWriteExclusiveAndModeSemantics(t *testing.T) {
	s, owner := stagedServer(t)
	mode := uint32(0o755)
	path := filepath.Join(s.home, "asset")
	for _, data := range []string{"first", "second"} {
		p := stagedParams(writeFileParams{Path: path, Exclusive: true, Mode: &mode}, []byte(data))
		id := stagedUpload(t, s, owner, p, []byte(data))
		r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id})
		requireRuntimeOK(t, r)
		if r.Result.(daemonrpc.CommitFileWriteResult).Written != (data == "first") {
			t.Fatalf("exclusive result: %+v", r)
		}
	}
	got, err := os.ReadFile(path)
	info, statErr := os.Stat(path)
	if err != nil || statErr != nil || string(got) != "first" {
		t.Fatalf("exclusive overwrite: %q %v %v", got, err, statErr)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o755 {
		t.Fatalf("mode=%v", info.Mode())
	}
	mode = 0o4755
	id := stagedUpload(t, s, owner, stagedParams(writeFileParams{Path: path, Mode: &mode}, []byte("invalid")), []byte("invalid"))
	if r := stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id}); r.Code != "bad_params" {
		t.Fatalf("privileged mode: %+v", r)
	}
}

func TestStagedWriteCommitReadmitsFrozenRuntime(t *testing.T) {
	s, owner := stagedServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 1, "open"))
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "ordinary")}, nil)
	p.runtimeScope = runtimeScope{"session-a", 1}
	id := stagedBegin(t, s, owner, p)
	// Isolate the commit's admission check from the fence's eager spool cleanup.
	gate := s.runtimeGateFor("session-a")
	gate.mu.Lock()
	gate.record.Generation = 2
	gate.mu.Unlock()
	r := stagedRPC(t, s, owner, "commit_file_write", fileWriteChunkParams{runtimeScope: p.runtimeScope, FileWriteChunkParams: daemonrpc.FileWriteChunkParams{WriteID: id}})
	if r.Code != "runtime_generation_stale" {
		t.Fatalf("frozen generation was not readmitted: %+v", r)
	}
	if len(s.fileWrites) != 0 {
		t.Fatal("stale commit retained upload")
	}
	if _, err := os.Stat(p.Path); !os.IsNotExist(err) {
		t.Fatalf("stale commit created target: %v", err)
	}
}

type stagedReplyWatchConn struct {
	net.Conn
	watch   atomic.Bool
	writing chan struct{}
}

func (c *stagedReplyWatchConn) Write(p []byte) (int, error) {
	if c.watch.Swap(false) {
		close(c.writing)
	}
	return c.Conn.Write(p)
}

func TestTCPStagedWriteLostCommitReplyDoesNotUndoOrReplay(t *testing.T) {
	s, _ := stagedServer(t)
	server, client := net.Pipe()
	conn := &stagedReplyWatchConn{Conn: server, writing: make(chan struct{})}
	done := make(chan struct{})
	go func() { s.handleTCPConn(conn, "token"); close(done) }()
	defer client.Close()
	reader := bufio.NewReader(client)
	path := filepath.Join(s.home, "committed")
	sendTCP(t, client, "begin", "token", "begin_file_write", stagedParams(writeFileParams{Path: path}, nil))
	r := readTCP(t, client, reader)
	if r.OK == nil || !*r.OK {
		t.Fatalf("begin: %+v", r)
	}
	id := r.Result.(map[string]any)["write_id"].(string)
	conn.watch.Store(true)
	sendTCP(t, client, "commit", "token", "commit_file_write", map[string]string{"write_id": id})
	<-conn.writing // local commit completed; the first reply byte is still blocked
	client.Close()
	<-done
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("lost reply undid local commit: %v", err)
	}
	if r := stagedRPC(t, s, &fileWriteOwner{}, "commit_file_write", map[string]string{"write_id": id}); r.Code != "file_write_missing" {
		t.Fatalf("lost reply created replay receipt: %+v", r)
	}
}

func TestStagedWriteConcurrentCommitAndShutdown(t *testing.T) {
	for i := 0; i < 16; i++ {
		s, owner := stagedServer(t)
		path := filepath.Join(s.home, "race")
		id := stagedUpload(t, s, owner, stagedParams(writeFileParams{Path: path}, []byte("new")), []byte("new"))
		start, committed, stopped := make(chan struct{}), make(chan response, 1), make(chan error, 1)
		go func() {
			<-start
			committed <- stagedRPC(t, s, owner, "commit_file_write", map[string]string{"write_id": id})
		}()
		go func() { <-start; stopped <- s.shutdownRuntimeProcesses(context.Background()) }()
		close(start)
		r, err := <-committed, <-stopped
		if err != nil {
			t.Fatal(err)
		}
		got, readErr := os.ReadFile(path)
		if r.OK && (readErr != nil || string(got) != "new") {
			t.Fatalf("admitted commit lost: %+v %q %v", r, got, readErr)
		}
		if !r.OK && !os.IsNotExist(readErr) {
			t.Fatalf("rejected commit mutated: %+v %q %v", r, got, readErr)
		}
		if s.fileWriteActive != 0 || len(s.fileWrites) != 0 {
			t.Fatal("shutdown returned before writes drained")
		}
	}
}

func TestStagedWriteConcurrentBeginAndClose(t *testing.T) {
	s, owner := stagedServer(t)
	p := stagedParams(writeFileParams{Path: filepath.Join(s.home, "target")}, nil)
	raw, _ := json.Marshal(p)
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.dispatch(request{Method: "begin_file_write", Params: raw, writeOwner: owner})
		}()
	}
	s.closeFileWriteOwner(owner)
	wg.Wait()
	if len(s.fileWrites) != 0 {
		t.Fatal("begin raced past owner close")
	}
}

func TestTCPStagedWriteBoundedFramesAndDisconnect(t *testing.T) {
	for _, size := range []int{0, maxFileChunkBytes - 1, maxFileChunkBytes, maxFileChunkBytes + 1, 768 << 10, 800 << 10, 6 << 20, 21 << 20} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			s, _ := stagedServer(t)
			serverConn, conn := net.Pipe()
			done := make(chan struct{})
			go func() { s.handleTCPConn(serverConn, "token"); close(done) }()
			defer conn.Close()
			reader := bufio.NewReader(conn)
			sequence := 0
			call := func(method string, p any) tcpFrame {
				t.Helper()
				sequence++
				requestID := fmt.Sprint(sequence)
				wire, _ := json.Marshal(map[string]any{"id": requestID, "token": "token", "method": method, "params": p})
				if len(wire)+1 >= maxTCPRequestBytes {
					t.Fatalf("request exceeds cap: %d", len(wire))
				}
				sendTCP(t, conn, requestID, "token", method, p)
				r := readTCP(t, conn, reader)
				if r.OK == nil || !*r.OK {
					t.Fatalf("%s: %+v", method, r)
				}
				if raw, _ := json.Marshal(r); len(raw) > 4096 {
					t.Fatalf("unbounded reply: %d", len(raw))
				}
				return r
			}
			data := bytes.Repeat([]byte{0x80}, size)
			path := filepath.Join(s.home, "large")
			p := stagedParams(writeFileParams{Path: path}, data)
			id := call("begin_file_write", p).Result.(map[string]any)["write_id"].(string)
			for offset := 0; offset < size; offset += maxFileChunkBytes {
				chunk := data[offset:min(size, offset+maxFileChunkBytes)]
				call("write_file_chunk", map[string]any{"write_id": id, "offset": offset, "content_base64": base64.StdEncoding.EncodeToString(chunk)})
			}
			call("commit_file_write", map[string]string{"write_id": id})
			got, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(got, data) {
				t.Fatalf("roundtrip %d: %v", size, err)
			}
			call("begin_file_write", p)
			conn.Close()
			<-done
			s.fileWriteMu.Lock()
			remaining := len(s.fileWrites)
			s.fileWriteMu.Unlock()
			if remaining != 0 {
				t.Fatal("disconnect retained upload")
			}
		})
	}
}

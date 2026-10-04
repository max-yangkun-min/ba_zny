package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func lifecycleServer(t *testing.T) *Server {
	t.Helper()
	home := t.TempDir()
	return &Server{home: home, workspace: home}
}

func runtimeRPC(t *testing.T, s *Server, method string, params map[string]any) response {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return s.dispatch(request{Method: method, Params: raw})
}
func runtimeControl(t *testing.T, s *Server, id string, generation int, action string) response {
	return runtimeRPC(t, s, "session_runtime_fence", map[string]any{"runtime_session_id": id, "runtime_generation": generation, "action": action})
}
func runtimeWrite(t *testing.T, s *Server, id string, generation int, content string) response {
	return runtimeRPC(t, s, "write_file", map[string]any{"runtime_session_id": id, "runtime_generation": generation, "path": filepath.Join(s.runtimeRoot(id), "skills", "demo", "SKILL.md"), "content_base64": base64.StdEncoding.EncodeToString([]byte(content))})
}
func requireRuntimeOK(t *testing.T, r response) {
	t.Helper()
	if !r.OK {
		t.Fatalf("RPC failed: %+v", r)
	}
}

func TestRuntimeFencePersistsAndRejectsLateWrites(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	requireRuntimeOK(t, runtimeWrite(t, s, "session-1", 1, "kept until commit"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	if _, err := os.Stat(s.runtimeRoot("session-1")); err != nil {
		t.Fatalf("close deleted assets: %v", err)
	}
	for _, generation := range []int{1, 2} {
		if r := runtimeWrite(t, s, "session-1", generation, "late"); r.OK {
			t.Fatalf("late write accepted: %+v", r)
		}
	}
	if r := runtimeControl(t, s, "session-1", 2, "open"); r.OK {
		t.Fatal("same closed epoch reopened")
	}
	// Repeating close models a lost successful ACK.
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "cleanup"))
	restarted := &Server{home: s.home, workspace: s.workspace}
	if r := runtimeControl(t, restarted, "session-1", 1, "open"); r.OK {
		t.Fatal("restart forgot tombstone")
	}
	if r := runtimeWrite(t, restarted, "session-1", 1, "resurrected"); r.OK {
		t.Fatal("restart accepted old writer")
	}
	requireRuntimeOK(t, runtimeControl(t, restarted, "session-1", 2, "cleanup"))
	if _, err := os.Stat(s.runtimeRoot("session-1")); !os.IsNotExist(err) {
		t.Fatalf("deleted runtime recreated: %v", err)
	}
}

func TestRuntimeFenceTimeoutKeepsClosedAndRollbackUsesNewEpoch(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 1, "open"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-b", 1, "open"))
	release, err := s.acquireRuntime(runtimeScope{"session-a", 1})
	if err != nil {
		t.Fatal(err)
	}
	closed := runtimeRPC(t, s, "session_runtime_fence", map[string]any{"runtime_session_id": "session-a", "runtime_generation": 2, "action": "close", "timeout_sec": 0.001})
	if closed.Code != "runtime_busy" {
		t.Fatalf("undrained close = %+v", closed)
	}
	if r := runtimeControl(t, s, "session-a", 2, "cleanup"); r.Code != "runtime_closed_required" {
		t.Fatalf("undrained cleanup = %+v", r)
	}
	requireRuntimeOK(t, runtimeWrite(t, s, "session-b", 1, "independent"))
	// This write was admitted before close; it may finish, but close cannot ACK yet.
	path := filepath.Join(s.runtimeRoot("session-a"), "owned")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("user content"), 0o644); err != nil {
		t.Fatal(err)
	}
	release()
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 2, "close"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 3, "open"))
	if r := runtimeControl(t, s, "session-a", 2, "cleanup"); r.OK {
		t.Fatal("late cleanup deleted reopened runtime")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "user content" {
		t.Fatalf("rollback lost files: %q %v", data, err)
	}
	requireRuntimeOK(t, runtimeWrite(t, s, "session-a", 3, "restored"))
}

func TestConcurrentSameGenerationCloseReturnsTheCompletedTransition(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	blocker := &blockingNativeSession{entered: entered, release: release}
	s.nativeSessions = map[string]nativeSession{"session-1": blocker}
	s.nativeScopes = map[string]runtimeScope{"session-1": {"session-1", 1}}
	results := make(chan response, 2)
	for range 2 {
		go func() {
			results <- runtimeRPC(t, s, "session_runtime_fence", map[string]any{
				"runtime_session_id": "session-1", "runtime_generation": 2,
				"action": "close", "timeout_sec": 2,
			})
		}()
	}
	for range 2 {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("same-generation close did not enter the native drain")
		}
	}
	// Both requests now passed their initial state check and are blocked before
	// the final G2 terminal-state check.
	close(release)
	for range 2 {
		select {
		case result := <-results:
			requireRuntimeOK(t, result)
			if result.Result.(daemonrpc.RuntimeFenceResult).State != "closed" {
				t.Fatalf("same-generation close result = %+v", result)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("same-generation close did not complete")
		}
	}
}

type blockingNativeSession struct {
	entered chan<- struct{}
	release <-chan struct{}
}

func (s *blockingNativeSession) ProviderID() string                  { return "fixture-blocking" }
func (s *blockingNativeSession) RuntimeID() string                   { return "fixture-blocking" }
func (s *blockingNativeSession) Initialize(string, string) error     { return nil }
func (s *blockingNativeSession) Chat(string, string, []string) error { return nil }
func (s *blockingNativeSession) Respond(int, any, any) error         { return nil }
func (s *blockingNativeSession) Cancel() error                       { return nil }
func (s *blockingNativeSession) ThreadID() string                    { return "" }
func (s *blockingNativeSession) ThreadIDAuthoritative() bool         { return false }
func (s *blockingNativeSession) CancelAndWait(context.Context) error {
	s.entered <- struct{}{}
	<-s.release
	return nil
}

func TestRuntimeCopyDeleteRollbackFencesLateRPCWithoutBlockingAnotherSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("named-pipe copy fixture is POSIX-only; Windows still compiles this package")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 1, "open"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-b", 1, "open"))

	source := filepath.Join(s.home, "plugin-source")
	if err := os.MkdirAll(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "a-ready"), []byte("ready"), 0o644); err != nil {
		t.Fatal(err)
	}
	pipe := filepath.Join(source, "z-block")
	if output, err := exec.Command("mkfifo", pipe).CombinedOutput(); err != nil {
		t.Fatalf("create controlled copy pipe: %v: %s", err, output)
	}
	if err := os.MkdirAll(s.runtimeRoot("session-a"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(s.runtimeRoot("session-a"), "plugins")
	copyDone := make(chan response, 1)
	go func() {
		copyDone <- runtimeRPC(t, s, "copy_directory", map[string]any{
			"runtime_session_id": "session-a", "runtime_generation": 1,
			"source": source, "target": target,
		})
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(target, "a-ready")); err == nil {
			break
		}
		select {
		case result := <-copyDone:
			t.Fatalf("copy RPC ended before reaching controlled pipe: %+v", result)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("copy RPC did not reach the controlled in-flight pipe")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// A delete cannot ACK while the already-admitted copy owns session-a's gate.
	if r := runtimeRPC(t, s, "session_runtime_fence", map[string]any{
		"runtime_session_id": "session-a", "runtime_generation": 2,
		"action": "close", "timeout_sec": 0.001,
	}); r.Code != "runtime_busy" {
		t.Fatalf("delete close while copy in flight = %+v", r)
	}
	// The other session has an independent gate and must keep making progress.
	requireRuntimeOK(t, runtimeWrite(t, s, "session-b", 1, "independent"))

	writer, err := os.OpenFile(pipe, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write([]byte("finish")); err != nil {
		_ = writer.Close()
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-copyDone:
		requireRuntimeOK(t, result)
	case <-time.After(2 * time.Second):
		t.Fatal("copy RPC did not finish after its pipe was released")
	}

	// Model a delete rollback: close the old epoch, then reopen only a newer one.
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 2, "close"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 3, "open"))
	if r := runtimeWrite(t, s, "session-a", 1, "late"); r.Code != "runtime_generation_stale" {
		t.Fatalf("late copy worker write after rollback = %+v", r)
	}
	if r := runtimeControl(t, s, "session-a", 2, "cleanup"); r.OK {
		t.Fatal("late cleanup removed the rollback generation")
	}
	requireRuntimeOK(t, runtimeWrite(t, s, "session-a", 3, "current"))
}

func TestRuntimeScopeProtectsPlatformPathsButNotBusinessFiles(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 1, "open"))
	path := filepath.Join(s.runtimeRoot("session-a"), "file")
	raw := map[string]any{"path": path, "content_base64": "eA=="}
	if r := runtimeRPC(t, s, "write_file", raw); r.Code != "runtime_scope_required" {
		t.Fatalf("unscoped write = %+v", r)
	}
	raw["runtime_session_id"] = "session-b"
	raw["runtime_generation"] = 1
	if r := runtimeRPC(t, s, "write_file", raw); r.Code != "runtime_scope_mismatch" {
		t.Fatalf("cross-session write = %+v", r)
	}
	for _, ancestor := range []string{s.home, filepath.Join(s.home, ".blade"), filepath.Join(s.home, ".blade", "runtime")} {
		if r := runtimeRPC(t, s, "remove_directory", map[string]any{"path": ancestor}); r.OK {
			t.Fatalf("ancestor removal accepted: %s", ancestor)
		}
	}
	requireRuntimeOK(t, runtimeRPC(t, s, "write_file", map[string]any{"path": filepath.Join(s.home, "business.txt"), "content_base64": "eA=="}))
	requireRuntimeOK(t, runtimeWrite(t, s, "session-a", 1, "initial"))
	if r := runtimeRPC(t, s, "rename_path", map[string]any{"source": s.runtimeRoot("session-a"), "target": filepath.Join(s.home, "moved")}); r.OK {
		t.Fatal("unscoped runtime rename accepted")
	}
	if r := runtimeRPC(t, s, "transfer_pull", map[string]any{"runtime_session_id": "session-a", "runtime_generation": 1, "path": path}); r.Code != "runtime_transfer_unsupported" {
		t.Fatalf("async platform transfer = %+v", r)
	}
	if runtime.GOOS != "windows" {
		alias := filepath.Join(s.home, "alias")
		if err := os.Symlink(s.runtimeRoot("session-a"), alias); err != nil {
			t.Fatal(err)
		}
		if r := runtimeRPC(t, s, "write_file", map[string]any{"path": filepath.Join(alias, "late"), "agent_access": true, "content_base64": "eA=="}); r.Code != "runtime_scope_required" {
			t.Fatalf("alias bypassed scope: %+v", r)
		}
	}
	lateDirectory := filepath.Join(s.runtimeRoot("session-a"), "late-directory")
	if r := runtimeRPC(t, s, "create_directory", map[string]any{"path": lateDirectory}); r.Code != "runtime_scope_required" {
		t.Fatalf("unscoped runtime directory creation = %+v", r)
	}
	requireRuntimeOK(t, runtimeControl(t, s, "session-a", 2, "close"))
	if r := runtimeRPC(t, s, "create_directory", map[string]any{"path": lateDirectory, "runtime_session_id": "session-a", "runtime_generation": 1}); r.Code != "runtime_generation_stale" {
		t.Fatalf("closed runtime directory recreation = %+v", r)
	}
	if _, err := os.Stat(lateDirectory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late runtime directory was created: %v", err)
	}
}

func TestRuntimeExclusiveWritePreservesContentAndExecuteBits(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	path := filepath.Join(s.runtimeRoot("session-1"), "bin", "demo")
	params := map[string]any{"runtime_session_id": "session-1", "runtime_generation": 1, "path": path, "content_base64": "Zmlyc3Q=", "exclusive": true, "mode": 0o755}
	requireRuntimeOK(t, runtimeRPC(t, s, "write_file", params))
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("mode = %v %v", info, err)
		}
	}
	if err := os.WriteFile(path, []byte("user edit"), 0o644); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := runtimeRPC(t, s, "write_file", params)
			if !r.OK || r.Result.(map[string]bool)["written"] {
				t.Errorf("existing file overwritten: %+v", r)
			}
		}()
	}
	wg.Wait()
	if data, err := os.ReadFile(path); err != nil || string(data) != "user edit" {
		t.Fatalf("user content lost: %q %v", data, err)
	}
	params["mode"] = 0o4755
	if r := runtimeRPC(t, s, "write_file", params); r.Code != "bad_params" {
		t.Fatalf("privileged mode accepted: %+v", r)
	}
}

func TestRuntimeCloseDrainsExecutionAndRejectsLateStart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process-group integration")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	params := map[string]any{"runtime_session_id": "session-1", "runtime_generation": 1, "execution_id": "in-flight"}
	requireRuntimeOK(t, runtimeRPC(t, s, "prepare_execution", params))
	marker := filepath.Join(s.home, "started")
	params["command"] = "trap '' TERM; printf ready > '" + marker + "'; while :; do sleep 10; done"
	params["cwd"] = s.home
	params["timeout_sec"] = 10
	result := make(chan response, 1)
	go func() { result <- runtimeRPC(t, s, "execute_command", params) }()
	defer s.cancelOlderRuntimeExecutions(runtimeScope{"session-1", 2})
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(marker); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("execution did not start")
		}
		time.Sleep(5 * time.Millisecond)
	}
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	select {
	case <-result:
	case <-time.After(time.Second):
		t.Fatal("close ACK preceded execution drain")
	}
	if r := runtimeRPC(t, s, "execute_command", params); r.OK {
		t.Fatal("late execution started after close")
	}
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "cleanup"))
}

func TestNativeClosedProviderRejectsLateChat(t *testing.T) {
	provider := &cliNativeSession{provider: cliNativeProvider{mode: "opencode"}}
	if err := provider.CancelAndWait(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := provider.Chat("late", "", nil); err == nil {
		t.Fatal("closed provider accepted a late Chat")
	}
	if err := provider.Initialize("", t.TempDir()); err == nil {
		t.Fatal("closed provider reinitialized")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	if r := runtimeRPC(t, s, "native_chat", map[string]any{"runtime_session_id": "session-1", "runtime_generation": 1, "session_id": "session-1", "runtime_id": "rt_opencode", "message": "late"}); r.Code != "runtime_generation_stale" {
		t.Fatalf("late native Chat = %+v", r)
	}
	if len(s.nativeSessions) != 0 {
		t.Fatal("late Chat created a provider")
	}
}

func TestRuntimeFenceDrainsNativeProcess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX native process integration")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	cmd := exec.Command("sh", "-c", "trap '' TERM; while :; do sleep 10; done")
	process, err := s.startNativeScopedProcess(runtimeScope{"session-1", 1}, cmd)
	if err != nil {
		t.Fatal(err)
	}
	go finishNativeProcess(process)
	native := &cliNativeSession{process: process, cmd: cmd, provider: cliNativeProvider{mode: "opencode"}}
	s.nativeSessions = map[string]nativeSession{"session-1": native}
	s.nativeScopes = map[string]runtimeScope{"session-1": {"session-1", 1}}
	defer native.Cancel()
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	select {
	case <-process.done:
	default:
		t.Fatal("close ACK before native process exit")
	}
	select {
	case <-process.terminationDone:
	default:
		t.Fatal("close ACK before process-group termination")
	}
	if len(s.nativeSessions) != 0 {
		t.Fatal("closed native session remains registered")
	}
	if err := native.Chat("late", "", nil); err == nil {
		t.Fatal("closed native process restarted")
	}
}

func TestRuntimeRestartFailsClosedForUnconfirmedWork(t *testing.T) {
	for _, record := range []runtimeRecord{
		{Generation: 1, State: "open", ProcessesMayBeRunning: true},
		{Generation: 2, State: "closing"},
		{Generation: 3, State: "opening"},
	} {
		t.Run(record.State, func(t *testing.T) {
			s := lifecycleServer(t)
			if err := s.persistRuntimeRecord("session-1", record); err != nil {
				t.Fatal(err)
			}
			restarted := &Server{home: s.home, workspace: s.workspace}
			for _, action := range []string{"open", "close", "cleanup"} {
				if r := runtimeControl(t, restarted, "session-1", int(record.Generation)+1, action); r.Code != "recovery_required" {
					t.Fatalf("unknown work accepted %s: %+v", action, r)
				}
			}
		})
	}
}

func TestRuntimeNativeProcessMarkerClearsOnlyAfterExit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX process fixture")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	process, err := s.startNativeScopedProcess(runtimeScope{"session-1", 1}, exec.Command("sh", "-c", "exit 0"))
	if err != nil {
		t.Fatal(err)
	}
	data, err := readRuntimeRecord(s.runtimeRecordPath("session-1"))
	if err != nil {
		t.Fatal(err)
	}
	var before runtimeRecord
	if err := json.Unmarshal(data, &before); err != nil {
		t.Fatal(err)
	}
	if !before.ProcessesMayBeRunning {
		t.Fatal("spawn was not durably marked")
	}
	go finishNativeProcess(process)
	select {
	case <-process.done:
	case <-time.After(time.Second):
		t.Fatal("native process did not exit")
	}
	data, err = readRuntimeRecord(s.runtimeRecordPath("session-1"))
	if err != nil {
		t.Fatal(err)
	}
	var after runtimeRecord
	if err := json.Unmarshal(data, &after); err != nil {
		t.Fatal(err)
	}
	if after.ProcessesMayBeRunning {
		t.Fatal("confirmed process exit did not clear marker")
	}
	restarted := &Server{home: s.home, workspace: s.workspace}
	requireRuntimeOK(t, runtimeControl(t, restarted, "session-1", 2, "close"))
}

func TestRuntimeGuardUsesActualRPCPathSemantics(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	raw := filepath.Join(s.runtimeRoot("session-1"), "file")
	if r := runtimeRPC(t, s, "write_file", map[string]any{"path": "  " + raw + "  ", "content_base64": "eA=="}); r.Code != "runtime_scope_required" {
		t.Fatalf("whitespace path bypassed fence: %+v", r)
	}
	if r := runtimeRPC(t, s, "transfer_pull", map[string]any{"path": filepath.Join(".blade", "runtime", "session-1", "file"), "root": t.TempDir()}); r.Code != "runtime_scope_required" {
		t.Fatalf("ignored transfer root bypassed fence: %+v", r)
	}
	if r := runtimeRPC(t, s, "remove_directory", map[string]any{}); r.OK {
		t.Fatal("empty path removed runtime ancestor")
	}
}

func TestNormalShutdownClearsProcessOwnershipBeforeRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shutdown fixture")
	}
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	process, err := s.startNativeScopedProcess(runtimeScope{"session-1", 1}, exec.Command("sh", "-c", "while :; do sleep 10; done"))
	if err != nil {
		t.Fatal(err)
	}
	go finishNativeProcess(process)
	native := &cliNativeSession{process: process, cmd: process.cmd}
	s.nativeSessions = map[string]nativeSession{"session-1": native}
	s.nativeScopes = map[string]runtimeScope{"session-1": {"session-1", 1}}
	defer native.Cancel()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := s.shutdownRuntimeProcesses(ctx); err != nil {
		t.Fatal(err)
	}
	if r := runtimeControl(t, s, "session-1", 1, "open"); r.Code != "runtime_stopping" {
		t.Fatalf("old receiver resumed: %+v", r)
	}
	restarted := &Server{home: s.home, workspace: s.workspace}
	requireRuntimeOK(t, runtimeControl(t, restarted, "session-1", 1, "open"))
	requireRuntimeOK(t, runtimeWrite(t, restarted, "session-1", 1, "normal restart"))
	// Repeated exit cleanup must not rewrite generations after a successor takes over.
	requireRuntimeOK(t, runtimeControl(t, restarted, "session-1", 2, "close"))
	if err := s.shutdownRuntimeProcesses(ctx); err != nil {
		t.Fatal(err)
	}
	third := &Server{home: s.home, workspace: s.workspace}
	if r := runtimeControl(t, third, "session-1", 1, "open"); r.Code != "runtime_generation_stale" {
		t.Fatalf("old shutdown rewound successor generation: %+v", r)
	}
}

type continuationSession struct {
	thread, runtimeID string
	closed            bool
}

func (s *continuationSession) ProviderID() string                  { return "fixture-continuation" }
func (s *continuationSession) RuntimeID() string                   { return s.runtimeID }
func (s *continuationSession) Initialize(thread, cwd string) error { s.thread = thread; return nil }
func (s *continuationSession) Chat(string, string, []string) error { return nil }
func (s *continuationSession) Respond(int, any, any) error         { return nil }
func (s *continuationSession) Cancel() error                       { s.closed = true; return nil }
func (s *continuationSession) CancelAndWait(context.Context) error { return s.Cancel() }
func (s *continuationSession) ThreadID() string                    { return s.thread }
func (s *continuationSession) ThreadIDAuthoritative() bool         { return true }

type continuationProvider struct{ sessions []*continuationSession }

func (p *continuationProvider) ID() string          { return "fixture-continuation" }
func (p *continuationProvider) DisplayName() string { return "fixture" }
func (p *continuationProvider) Protocol() string    { return "fixture" }
func (p *continuationProvider) Start(sessionID, runtimeID, cwd, home string, sink func(any), start nativeProcessStarter) (nativeSession, error) {
	session := &continuationSession{runtimeID: runtimeID}
	p.sessions = append(p.sessions, session)
	return session, nil
}

func TestNativeStopCanContinueSameEpochAndThread(t *testing.T) {
	provider := &continuationProvider{}
	nativeProviders[provider.ID()] = provider
	defer delete(nativeProviders, provider.ID())
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	params := map[string]any{"runtime_session_id": "session-1", "runtime_generation": 1, "session_id": "session-1", "runtime_id": provider.ID(), "thread_id": "existing-thread", "message": "hello"}
	requireRuntimeOK(t, runtimeRPC(t, s, "native_chat", params))
	requireRuntimeOK(t, runtimeRPC(t, s, "native_cancel", params))
	requireRuntimeOK(t, runtimeRPC(t, s, "native_chat", params))
	if len(provider.sessions) != 2 || !provider.sessions[0].closed || provider.sessions[1].thread != "existing-thread" {
		t.Fatalf("Stop did not recreate the provider with its thread: %+v", provider.sessions)
	}
	gate := s.runtimeGateFor("session-1")
	if gate.record.Generation != 1 || gate.record.State != "open" {
		t.Fatalf("ordinary Stop fenced session: %+v", gate.record)
	}
}

func TestFailedQuiesceResumeKeepsExistingAdmissionOwnership(t *testing.T) {
	s := lifecycleServer(t)
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	release, err := s.acquireRuntime(runtimeScope{"session-1", 1})
	if err != nil {
		t.Fatal(err)
	}
	original := s.runtimeGateFor("session-1")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := s.shutdownRuntimeProcesses(ctx); err == nil {
		t.Fatal("undrained shutdown succeeded")
	}
	s.resumeAfterConfirmedRollback() // no successor was spawned
	if s.runtimeGateFor("session-1") != original {
		t.Fatal("rollback lost an in-flight admission")
	}
	release()
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
}

func TestRuntimeHandoverResumesOnlyConfirmedRollback(t *testing.T) {
	for _, outcome := range []string{"success", "confirmed", "unknown"} {
		t.Run(outcome, func(t *testing.T) {
			s := lifecycleServer(t)
			requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
			disconnected, reconnected := false, false
			s.disconnectForHandover = func() { disconnected = true }
			s.reconnectAfterRollback = func() { reconnected = true }
			err := s.handoverRuntime(context.Background(), ClientConfig{}, "unused", func(ClientConfig, string) error {
				if !s.runtimeIsStopping() || !disconnected {
					t.Fatal("successor started before receiver quiesced")
				}
				if r := runtimeWrite(t, s, "session-1", 1, "old receiver"); r.Code != "runtime_stopping" {
					t.Fatalf("old receiver still admitted: %+v", r)
				}
				if outcome == "success" {
					return nil
				}
				// A successor may have served another generation before its failed handover.
				if err := s.persistRuntimeRecord("session-1", runtimeRecord{Generation: 4, State: "closed"}); err != nil {
					t.Fatal(err)
				}
				return &handoverFailure{cause: errors.New("handover failed"), rollbackSafe: outcome == "confirmed"}
			})
			if outcome == "success" {
				if err != nil || !s.runtimeIsStopping() || reconnected {
					t.Fatal("successful handover reopened old receiver")
				}
				return
			}
			if err == nil {
				t.Fatal("failed handover returned success")
			}
			if outcome == "unknown" {
				if !s.runtimeIsStopping() || reconnected {
					t.Fatal("unknown successor ownership reopened old receiver")
				}
				return
			}
			if s.runtimeIsStopping() || !reconnected {
				t.Fatal("confirmed rollback did not resume old receiver")
			}
			if r := runtimeControl(t, s, "session-1", 1, "open"); r.Code != "runtime_generation_stale" {
				t.Fatalf("rollback used stale cached generation: %+v", r)
			}
		})
	}
}

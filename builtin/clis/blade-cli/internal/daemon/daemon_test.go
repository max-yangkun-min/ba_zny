package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestSocketPermissionsAllowHostBackendConnection(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "blade-daemon.sock")
	workspace := t.TempDir()
	home := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{SockPath: socketPath, Workspace: workspace, Home: home})
	}()

	var info os.FileInfo
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var err error
		info, err = os.Stat(socketPath)
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if info == nil {
		cancel()
		t.Fatalf("daemon socket was not created: %s", socketPath)
	}
	if got := info.Mode().Perm(); got != 0o666 {
		cancel()
		t.Fatalf("socket permissions = %o, want 666", got)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("daemon stopped with error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon did not stop after cancellation")
	}
}

func TestDispatchFileOps(t *testing.T) {
	workspace := t.TempDir()
	home := filepath.Join(workspace, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: workspace,
		home:      home,
	}

	writeParams, _ := json.Marshal(writeFileParams{
		Path:          "notes/hello.txt",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("hello")),
	})
	writeResp := server.dispatch(request{Method: "write_file", Params: writeParams})
	if !writeResp.OK {
		t.Fatalf("write_file failed: %+v", writeResp)
	}

	readParams, _ := json.Marshal(readFileParams{Path: "notes/hello.txt"})
	readResp := server.dispatch(request{Method: "read_file", Params: readParams})
	if !readResp.OK {
		t.Fatalf("read_file failed: %+v", readResp)
	}
	result, ok := readResp.Result.(daemonrpc.ReadFileResult)
	if !ok {
		t.Fatalf("unexpected read result type: %T", readResp.Result)
	}
	data, err := base64.StdEncoding.DecodeString(result.Content)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "hello" {
		t.Fatalf("unexpected read content: %q", string(data))
	}

	listParams, _ := json.Marshal(listDirParams{Path: "notes"})
	listResp := server.dispatch(request{Method: "list_dir", Params: listParams})
	if !listResp.OK {
		t.Fatalf("list_dir failed: %+v", listResp)
	}
	rows, ok := listResp.Result.([]listDirEntry)
	if !ok {
		t.Fatalf("unexpected list result type: %T", listResp.Result)
	}
	if len(rows) != 1 || rows[0].Name != "hello.txt" {
		t.Fatalf("unexpected list result: %+v", rows)
	}
}

func TestMergeEnvironmentOverridesWithoutDuplicateKeys(t *testing.T) {
	base := []string{"PATH=/old", "KEEP=value", "PATH=/stale"}
	got := mergeEnvironment(base, map[string]string{"PATH": "/new", "ADDED": "完整值"})

	counts := map[string]int{}
	values := map[string]string{}
	for _, item := range got {
		key, value, found := strings.Cut(item, "=")
		if !found {
			continue
		}
		counts[key]++
		values[key] = value
	}
	if counts["PATH"] != 1 {
		t.Fatalf("PATH entries = %d, want 1: %v", counts["PATH"], got)
	}
	if values["PATH"] != "/new" {
		t.Fatalf("PATH = %q, want request override", values["PATH"])
	}
	if values["ADDED"] != "完整值" {
		t.Fatalf("ADDED = %q, want complete request value", values["ADDED"])
	}
}

func TestMergeEnvironmentPreservesWindowsDriveEntries(t *testing.T) {
	base := []string{"=C:=C:\\work", "=D:=D:\\tmp", "PATH=C:\\Windows"}
	got := mergeEnvironment(base, map[string]string{"PATH": "C:\\Custom"})

	values := map[string]string{}
	for _, item := range got {
		key, value, found := environmentEntry(item)
		if found {
			values[key] = value
		}
	}
	if values["=C:"] != `C:\work` || values["=D:"] != `D:\tmp` {
		t.Fatalf("drive entries were not preserved: %v", got)
	}
	if values["PATH"] != `C:\Custom` {
		t.Fatalf("PATH = %q, want override", values["PATH"])
	}
}

func TestCancelExecutionStopsProcessGroup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix process-group assertion")
	}
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	marker := filepath.Join(workspace, "still-running.txt")
	executionID := "exec-cancel-test"
	if err := server.prepareExecution(executionID); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		_, err := server.executeCommand(executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: executionID, Command: "(trap '' TERM; while true; do printf x >> " + marker + "; sleep 0.02; done) >/dev/null 2>&1 & wait", Cwd: workspace, TimeoutSec: 300}})
		done <- err
	}()
	defer func() {
		_, _ = server.cancelExecution(executionID, false)
		select {
		case <-finished:
		case <-time.After(5 * time.Second):
			t.Errorf("process group cleanup did not finish")
		}
	}()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		info, err := os.Stat(marker)
		if err == nil && info.Size() > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if info, err := os.Stat(marker); err != nil || info.Size() == 0 {
		t.Fatalf("command did not start: info=%v err=%v", info, err)
	}

	params, _ := json.Marshal(cancelExecutionParams{ExecutionIDParams: daemonrpc.ExecutionIDParams{ExecutionID: executionID}})
	resp := server.dispatch(request{Method: "cancel_execution", Params: params})
	if !resp.OK {
		t.Fatalf("cancel_execution failed: %+v", resp)
	}

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("execute_command did not stop after cancellation")
	}
	info, err := os.Stat(marker)
	if err != nil {
		t.Fatal(err)
	}
	sizeAfterCancel := info.Size()
	time.Sleep(150 * time.Millisecond)
	info, err = os.Stat(marker)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() != sizeAfterCancel {
		t.Fatalf("child process kept running: size %d -> %d", sizeAfterCancel, info.Size())
	}
}

func TestCancelExecutionBeforeStartPreventsCommand(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	executionID := "exec-cancel-before-start"
	if err := server.prepareExecution(executionID); err != nil {
		t.Fatal(err)
	}
	cancelled, err := server.cancelExecution(executionID, false)
	if err != nil || !cancelled {
		t.Fatalf("cancelExecution() = (%v, %v), want (true, nil)", cancelled, err)
	}

	marker := filepath.Join(workspace, "must-not-exist.txt")
	_, err = server.executeCommand(executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: executionID, Command: "printf started > " + marker, Cwd: workspace, TimeoutSec: 30}})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("executeCommand() error = %v, want context.Canceled", err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled command created marker: %v", err)
	}
}

func TestCancelExecutionAfterCompletionDoesNotCreateTombstone(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	executionID := "exec-already-complete"
	if err := server.prepareExecution(executionID); err != nil {
		t.Fatal(err)
	}
	if _, err := server.executeCommand(executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: executionID, Command: "printf done", Cwd: workspace, TimeoutSec: 30}}); err != nil {
		t.Fatal(err)
	}

	cancelled, err := server.cancelExecution(executionID, false)
	if err != nil {
		t.Fatal(err)
	}
	if cancelled {
		t.Fatal("completed execution reported as cancelled")
	}
	if len(server.prepared) != 0 {
		t.Fatal("completed execution retained preparation state")
	}
}

func TestExecuteCommandValidationFailureClearsPreparation(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}

	tests := []struct {
		name   string
		params executeCommandParams
	}{
		{
			name:   "missing command",
			params: executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: "exec-empty-command", Cwd: workspace}},
		},
		{
			name:   "command and argv",
			params: executeCommandParams{Argv: []string{"echo", "unsafe"}, ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: "exec-ambiguous", Command: "echo unsafe"}},
		},
		{
			name:   "empty argv",
			params: executeCommandParams{Argv: []string{}, ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: "exec-empty-argv"}},
		},
		{
			name:   "empty executable",
			params: executeCommandParams{Argv: []string{"", "unsafe"}, ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: "exec-empty-executable"}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := server.prepareExecution(tt.params.ExecutionID); err != nil {
				t.Fatal(err)
			}
			if _, err := server.executeCommand(tt.params); err == nil {
				t.Fatal("executeCommand() unexpectedly succeeded")
			}
			if _, prepared := server.prepared[tt.params.ExecutionID]; prepared {
				t.Fatalf("preparation %q was retained", tt.params.ExecutionID)
			}
			cancelled, err := server.cancelExecution(tt.params.ExecutionID, false)
			if err != nil {
				t.Fatal(err)
			}
			if cancelled {
				t.Fatal("validation failure left a cancellable preparation")
			}
		})
	}
}

func TestExecuteCommandAcceptsCwdOutsideAllowedRoots(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	executionID := "exec-outside-cwd"
	if err := server.prepareExecution(executionID); err != nil {
		t.Fatal(err)
	}

	result, err := server.executeCommand(executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: executionID, Command: "pwd", Cwd: outside, AgentAccess: true}})

	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(result.(daemonrpc.CommandResult).Output); got != outside {
		t.Fatalf("pwd = %q, want %q", got, outside)
	}
}

func TestExecuteCommandCapsOutputBeforeRPCResponse(t *testing.T) {
	direct := boundedCommandOutput{limit: 5}
	_, _ = direct.Write([]byte("abcdefghij"))
	if direct.buffer.String() != "abcde" || !direct.truncated {
		t.Fatalf("bounded writer = %q truncated=%v", direct.buffer.String(), direct.truncated)
	}
	workspace := t.TempDir()
	server := &Server{workspace: workspace, home: filepath.Join(workspace, "home")}
	const executionID = "exec-output-cap"
	if err := server.prepareExecution(executionID); err != nil {
		t.Fatal(err)
	}
	result, err := server.executeCommand(executeCommandParams{ExecuteCommandParams: daemonrpc.ExecuteCommandParams{ExecutionID: executionID, Command: "echo abcdefghij", Cwd: workspace, AgentAccess: true, MaxOutputBytes: 5}})
	if err != nil {
		t.Fatal(err)
	}
	if result.(daemonrpc.CommandResult).Output != "abcde" || result.(daemonrpc.CommandResult).Truncated != true || *result.(daemonrpc.CommandResult).ExitCode != 0 {
		t.Fatalf("bounded result = %#v", result)
	}
}

func TestCancelExecutionBeforePrepareRejectsLatePreparation(t *testing.T) {
	server := &Server{}
	executionID := "exec-cancel-before-prepare"

	cancelled, err := server.cancelExecution(executionID, true)
	if err != nil || !cancelled {
		t.Fatalf("cancelExecution() = (%v, %v), want (true, nil)", cancelled, err)
	}
	if err := server.prepareExecution(executionID); !errors.Is(err, context.Canceled) {
		t.Fatalf("prepareExecution() error = %v, want context.Canceled", err)
	}
	if len(server.prepared) != 0 || len(server.cancelledPrep) != 0 {
		t.Fatal("late preparation left cancellation state behind")
	}
}

func TestPendingPreparationCancellationsAreBounded(t *testing.T) {
	server := &Server{}

	for i := 0; i < maxCancelledPreparations+100; i++ {
		id := fmt.Sprintf("exec-pending-%d", i)
		cancelled, err := server.cancelExecution(id, true)
		if err != nil || !cancelled {
			t.Fatalf("cancelExecution(%q) = (%v, %v)", id, cancelled, err)
		}
	}

	if got := len(server.cancelledPrep); got != maxCancelledPreparations {
		t.Fatalf("cancelled preparation count = %d, want %d", got, maxCancelledPreparations)
	}
}

func TestInitSessionRejectsExistingDirectory(t *testing.T) {
	home := t.TempDir()
	server := &Server{home: home}
	params := initSessionParams{SessionID: "session-1"}

	result, err := server.initSession(params)
	if err != nil {
		t.Fatalf("first initSession failed: %v", err)
	}
	workspacePath := result["workspace_path"]
	if workspacePath == "" {
		t.Fatal("first initSession returned no workspace_path")
	}
	if _, err := server.initSession(params); err == nil {
		t.Fatal("second initSession unexpectedly reused an existing directory")
	}
	if _, err := os.Stat(workspacePath); err != nil {
		t.Fatalf("existing session directory was changed: %v", err)
	}
}

func TestCreateDirectoryExclusiveDoesNotReuseExistingDirectory(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      workspace,
	}
	target := filepath.Join(workspace, "project")
	params, _ := json.Marshal(createDirectoryParams{Path: target, Exclusive: true})

	first := server.dispatch(request{Method: "create_directory", Params: params})
	if !first.OK {
		t.Fatalf("first create_directory failed: %+v", first)
	}
	second := server.dispatch(request{Method: "create_directory", Params: params})
	if second.OK {
		t.Fatalf("exclusive create unexpectedly reused existing directory: %+v", second)
	}
}

func TestCreateDirectoryExclusiveCreatesMissingParents(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      workspace,
	}
	target := filepath.Join(workspace, ".blade", "runtime", "session-1", "skills")
	if _, err := server.fenceRuntime(runtimeFenceParams{runtimeScope: runtimeScope{"session-1", 1}, RuntimeFenceParams: daemonrpc.RuntimeFenceParams{Action: "open"}}); err != nil {
		t.Fatal(err)
	}
	params, _ := json.Marshal(map[string]any{"path": target, "exclusive": true, "runtime_session_id": "session-1", "runtime_generation": 1})

	result := server.dispatch(request{Method: "create_directory", Params: params})
	if !result.OK {
		t.Fatalf("create_directory failed: %+v", result)
	}
	if info, err := os.Stat(target); err != nil || !info.IsDir() {
		t.Fatalf("target directory was not created: info=%v err=%v", info, err)
	}
}

func TestCreateDirectoryRejectsProjectSymlinkEscape(t *testing.T) {
	home := t.TempDir()
	project := filepath.Join(home, "project")
	outside := filepath.Join(home, "outside")
	if err := os.MkdirAll(filepath.Join(project, ".share"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(project, ".share", "link")); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: project,
		home:      home,
	}
	params, _ := json.Marshal(createDirectoryParams{
		Path: filepath.Join(project, ".share", "link", "new"),
		Root: project,
	})

	result := server.dispatch(request{Method: "create_directory", Params: params})

	if result.OK {
		t.Fatalf("create_directory followed a symlink outside project: %+v", result)
	}
	if _, err := os.Stat(filepath.Join(outside, "new")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outside directory was created: %v", err)
	}
}

func TestCopyDirectoryClaimsTargetExclusively(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      workspace,
	}
	source := filepath.Join(workspace, "source")
	target := filepath.Join(workspace, "target")
	if err := os.Mkdir(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "data.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	results := make(chan error, 2)
	for range 2 {
		go func() {
			<-start
			_, err := server.copyDirectory(source, target)
			results <- err
		}()
	}
	close(start)

	successes := 0
	failures := 0
	for range 2 {
		if err := <-results; err != nil {
			failures++
		} else {
			successes++
		}
	}
	if successes != 1 || failures != 1 {
		t.Fatalf("expected one owner and one conflict, got successes=%d failures=%d", successes, failures)
	}
	data, err := os.ReadFile(filepath.Join(target, "data.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "keep" {
		t.Fatalf("unexpected copied content: %q", string(data))
	}
}

func TestResolvePathRejectsOutsideRoots(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	if _, err := server.resolvePath("../../etc/passwd", false); err == nil {
		t.Fatal("expected resolvePath to reject outside path")
	}
}

func TestResolvePathAllowsReadOnlyRootsForReadsOnly(t *testing.T) {
	workspace := t.TempDir()
	metaRoot := filepath.Join(t.TempDir(), "sandbox-meta")
	server := &Server{
		workspace:     workspace,
		home:          filepath.Join(workspace, "home"),
		readOnlyRoots: []string{metaRoot},
	}
	metaFile := filepath.Join(metaRoot, "AGENTS.md")

	if got, err := server.resolvePath(metaFile, true); err != nil || got != metaFile {
		t.Fatalf("expected read-only root to resolve for reads, got path=%q err=%v", got, err)
	}
	if _, err := server.resolvePath(metaFile, false); err == nil {
		t.Fatal("expected read-only root to be rejected for writes/execute cwd")
	}
}

func TestListRootsReturnsExpandedWorkspaceAndAllowedPaths(t *testing.T) {
	workspace := filepath.Join(t.TempDir(), "workspace")
	home := filepath.Join(t.TempDir(), "home")
	shared := filepath.Join(t.TempDir(), "shared")
	server := &Server{
		workspace:  workspace,
		home:       home,
		extraRoots: []string{home, shared, shared},
	}

	roots := server.listRoots()

	want := []string{workspace, home, shared}
	if !reflect.DeepEqual(roots, want) {
		t.Fatalf("listRoots() = %v, want %v", roots, want)
	}
}

func TestListDirIncludesOnlyAuthorizedDirectorySymlinks(t *testing.T) {
	realWorkspace := t.TempDir()
	workspace := filepath.Join(t.TempDir(), "workspace-link")
	if err := os.Symlink(realWorkspace, workspace); err != nil {
		t.Fatal(err)
	}
	project := filepath.Join(realWorkspace, "releases", "app")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(project, filepath.Join(realWorkspace, "current")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(realWorkspace, "outside")); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}

	rows, err := server.listDir(listDirParams{Path: workspace, Root: workspace})
	if err != nil {
		t.Fatal(err)
	}
	directories := make(map[string]bool, len(rows))
	for _, row := range rows {
		directories[row.Name] = row.IsDir
	}
	if !directories["current"] {
		t.Fatal("authorized directory symlink was not listed as a directory")
	}
	if directories["outside"] {
		t.Fatal("directory symlink outside allowed roots was listed as a directory")
	}
	if _, err := server.listDir(listDirParams{
		Path: filepath.Join(workspace, "outside"),
		Root: workspace,
	}); err == nil {
		t.Fatal("listing a directory symlink outside allowed roots unexpectedly succeeded")
	}
}

func TestListDirRequiresAgentAccessOutsideRegisteredRoots(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "report.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}

	if _, err := server.listDir(listDirParams{Path: outside}); err == nil {
		t.Fatal("rootless platform listing outside registered roots unexpectedly succeeded")
	}
	rows, err := server.listDir(listDirParams{
		Path:        outside,
		AgentAccess: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Name != "report.txt" {
		t.Fatalf("unexpected agent listing: %+v", rows)
	}
}

func TestCopyDirectoryIgnoresPocketBaseRuntimeState(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{workspace: workspace, home: workspace}
	source := filepath.Join(workspace, "source")
	target := filepath.Join(workspace, "target")
	for _, dir := range []string{
		filepath.Join(source, ".pb"),
		filepath.Join(source, "pb_data"),
		filepath.Join(source, "pb_migrations"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{
		filepath.Join(source, ".pb", "superuser.json"):      "secret",
		filepath.Join(source, "pb_data", "data.db"):         "private records",
		filepath.Join(source, "pb_migrations", "schema.js"): "// schema",
		filepath.Join(source, "main.js"):                    "// app",
	}
	for path, content := range files {
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	count, err := server.copyDirectory(source, target, ".pb", "pb_data")
	if err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("expected 2 source files, got %d", count)
	}
	for _, ignored := range []string{
		filepath.Join(target, ".pb"),
		filepath.Join(target, "pb_data"),
	} {
		if _, err := os.Stat(ignored); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("runtime state was copied: %s (%v)", ignored, err)
		}
	}
	for _, kept := range []string{
		filepath.Join(target, "pb_migrations", "schema.js"),
		filepath.Join(target, "main.js"),
	} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("source artifact missing: %s (%v)", kept, err)
		}
	}
}

func TestRuntimeNameKeyIsCaseInsensitive(t *testing.T) {
	if got := runtimeNameKey("PB_DATA"); got != "pb_data" {
		t.Fatalf("runtime name key mismatch: %q", got)
	}
}

func TestCopyDirectoryRejectsTargetInsideSource(t *testing.T) {
	workspace := t.TempDir()
	source := filepath.Join(workspace, "source")
	if err := os.Mkdir(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "data.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}
	target := filepath.Join(source, "nested")

	if _, err := server.copyDirectory(source, target); err == nil {
		t.Fatal("copy into source descendant unexpectedly succeeded")
	}
	if _, err := os.Stat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("descendant target was created: %v", err)
	}
}

func TestCopyDirectoryRewritesInternalAbsoluteLinks(t *testing.T) {
	workspace := t.TempDir()
	source := filepath.Join(workspace, "source")
	assets := filepath.Join(source, "z-assets")
	if err := os.MkdirAll(assets, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assets, "note.txt"), []byte("draft content"), 0o644); err != nil {
		t.Fatal(err)
	}
	external := filepath.Join(workspace, "external.txt")
	if err := os.WriteFile(external, []byte("external content"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, link := range map[string]string{
		"internal.txt":   filepath.Join(assets, "note.txt"),
		"a-internal-dir": assets,
		"a-chain-dir":    filepath.Join(source, "z-chain-dir"),
		"z-chain-dir":    assets,
		"relative.txt":   filepath.Join("z-assets", "note.txt"),
		"external.txt":   external,
	} {
		if err := os.Symlink(link, filepath.Join(source, name)); err != nil {
			t.Fatal(err)
		}
	}
	target := filepath.Join(workspace, "target")
	server := &Server{workspace: workspace, home: workspace}
	generic := filepath.Join(workspace, "generic-copy")
	if _, err := server.copyDirectory(source, generic); err != nil {
		t.Fatal(err)
	}
	if link, err := os.Readlink(filepath.Join(generic, "internal.txt")); err != nil || link != filepath.Join(assets, "note.txt") {
		t.Fatalf("generic copy changed the authored link: %q, %v", link, err)
	}
	if _, err := server.copyDirectoryWithOptions(source, target, true); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(source); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"internal.txt", filepath.Join("a-internal-dir", "note.txt"), filepath.Join("a-chain-dir", "note.txt")} {
		content, err := os.ReadFile(filepath.Join(target, name))
		if err != nil || string(content) != "draft content" {
			t.Fatalf("copied link %s is broken: %q, %v", name, content, err)
		}
	}
	for _, name := range []string{"internal.txt", "a-internal-dir", "a-chain-dir", "z-chain-dir"} {
		link, err := os.Readlink(filepath.Join(target, name))
		if err != nil || filepath.IsAbs(link) {
			t.Fatalf("internal link %s was not rewritten: %q, %v", name, link, err)
		}
	}
	if link, err := os.Readlink(filepath.Join(target, "relative.txt")); err != nil || link != filepath.Join("z-assets", "note.txt") {
		t.Fatalf("relative link changed: %q, %v", link, err)
	}
	if link, err := os.Readlink(filepath.Join(target, "external.txt")); err != nil || link != external {
		t.Fatalf("external link changed: %q, %v", link, err)
	}
}

func TestPathInfoReturnsCanonicalDirectory(t *testing.T) {
	workspace := t.TempDir()
	target := filepath.Join(workspace, "target")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(workspace, "project")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}
	raw, err := json.Marshal(listDirParams{Path: link})
	if err != nil {
		t.Fatal(err)
	}

	result := server.dispatch(request{Method: "path_info", Params: raw})

	if !result.OK {
		t.Fatalf("path_info failed: %s", result.Error)
	}
	info, ok := result.Result.(daemonrpc.PathInfo)
	if !ok {
		t.Fatalf("unexpected result type: %T", result.Result)
	}
	if info.CanonicalPath != target {
		t.Fatalf("canonical path = %v, want %s", info.CanonicalPath, target)
	}
	if info.IsDir != true {
		t.Fatalf("symlinked directory is_dir = %v", info.IsDir)
	}
}

func TestReadFileRejectsMaxBytesBeforeReading(t *testing.T) {
	workspace := t.TempDir()
	path := filepath.Join(workspace, "large.bin")
	if err := os.WriteFile(path, []byte("12345"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}
	raw, err := json.Marshal(readFileParams{
		Path:     path,
		Root:     workspace,
		MaxBytes: 4,
	})
	if err != nil {
		t.Fatal(err)
	}

	result := server.dispatch(request{Method: "read_file", Params: raw})

	if result.OK {
		t.Fatal("oversized read unexpectedly succeeded")
	}
}

func TestReadFileAllowsPathOutsideConfiguredRoots(t *testing.T) {
	workspace := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}

	data, err := server.readFile(readFileParams{
		Path:        outside,
		AgentAccess: true,
	})
	if err != nil {
		t.Fatalf("read outside path: %v", err)
	}
	if string(data) != "outside" {
		t.Fatalf("unexpected content: %q", data)
	}
}

func TestProjectFileOpsRejectSymlinkEscape(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	outside := filepath.Join(workspace, "outside")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outside, "important.txt")
	if err := os.WriteFile(outsideFile, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(project, "linked")); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}

	if _, err := server.readFile(readFileParams{
		Path: filepath.Join(project, "linked", "important.txt"),
		Root: project,
	}); err == nil {
		t.Fatal("expected project read through escaping symlink to fail")
	}
	if err := server.writeFile(writeFileParams{
		Path:          filepath.Join(project, "linked", "important.txt"),
		Root:          project,
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("changed")),
	}); err == nil {
		t.Fatal("expected project write through escaping symlink to fail")
	}
	data, err := os.ReadFile(outsideFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "keep" {
		t.Fatalf("outside file changed: %q", data)
	}
}

func TestAgentWriteFollowsSymlinkOutsideHome(t *testing.T) {
	base := t.TempDir()
	home := filepath.Join(base, "home")
	project := filepath.Join(home, "project")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outside, "important.txt")
	if err := os.WriteFile(target, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(home, "linked.txt")); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: project, home: home}

	err := server.writeFile(writeFileParams{
		Path:          filepath.Join(home, "linked.txt"),
		AgentAccess:   true,
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("changed")),
	})
	if err != nil {
		t.Fatal(err)
	}
	data, readErr := os.ReadFile(target)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if string(data) != "changed" {
		t.Fatalf("outside target = %q, want changed", data)
	}
}

func TestProjectPathMutationsStayInsideRoot(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.MkdirAll(filepath.Join(project, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(project, "docs", "notes.txt")
	if err := os.WriteFile(source, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}

	renamed := filepath.Join(project, "docs", "renamed.txt")
	if err := server.renamePath(pathOperationParams{
		Source: source,
		Target: renamed,
		Root:   project,
	}); err != nil {
		t.Fatalf("rename path: %v", err)
	}
	copied := filepath.Join(project, "docs", "copied.txt")
	if err := server.copyPath(pathOperationParams{
		Source: renamed,
		Target: copied,
		Root:   project,
	}); err != nil {
		t.Fatalf("copy path: %v", err)
	}
	if data, err := os.ReadFile(copied); err != nil || string(data) != "hello" {
		t.Fatalf("copied data = %q, err=%v", data, err)
	}
	if err := server.removePath(pathOperationParams{
		Path: copied,
		Root: project,
	}); err != nil {
		t.Fatalf("remove path: %v", err)
	}
	if _, err := os.Stat(copied); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("copied path still exists: %v", err)
	}
	if err := server.removePath(pathOperationParams{
		Path: project,
		Root: project,
	}); err == nil {
		t.Fatal("workspace root removal unexpectedly succeeded")
	}
	if err := server.renamePath(pathOperationParams{
		Source: renamed,
		Target: filepath.Join(workspace, "outside.txt"),
		Root:   project,
	}); err == nil {
		t.Fatal("rename outside project unexpectedly succeeded")
	}
}

func TestProjectPathMutationsPreserveSymlinkLeaf(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	target := filepath.Join(project, "target.txt")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	removeLink := filepath.Join(project, "remove-link")
	if err := os.Symlink(target, removeLink); err != nil {
		t.Fatal(err)
	}
	renameLink := filepath.Join(project, "rename-link")
	if err := os.Symlink(target, renameLink); err != nil {
		t.Fatal(err)
	}
	server := &Server{workspace: workspace, home: workspace}

	if err := server.removePath(pathOperationParams{
		Path: removeLink,
		Root: project,
	}); err != nil {
		t.Fatalf("remove symlink: %v", err)
	}
	if _, err := os.Lstat(removeLink); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("symlink still exists: %v", err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "keep" {
		t.Fatalf("target changed after symlink removal: data=%q err=%v", data, err)
	}

	renamedLink := filepath.Join(project, "renamed-link")
	if err := server.renamePath(pathOperationParams{
		Source: renameLink,
		Target: renamedLink,
		Root:   project,
	}); err != nil {
		t.Fatalf("rename symlink: %v", err)
	}
	if info, err := os.Lstat(renamedLink); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("renamed path is not a symlink: info=%v err=%v", info, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "keep" {
		t.Fatalf("target changed after symlink rename: data=%q err=%v", data, err)
	}
}

func TestBladeHomeResolvesLocalPaths(t *testing.T) {
	workspace := t.TempDir()
	bladeHome := filepath.Join(t.TempDir(), ".blade")
	os.MkdirAll(bladeHome, 0o755)

	// client 模式：home = ~/.blade，server 发送 ~/.blade/... 路径
	server := &Server{
		workspace: workspace,
		home:      bladeHome,
	}

	// ~/.blade/智能助手工作空间/sess1 可以解析
	sessionDir := filepath.Join(bladeHome, "智能助手工作空间", "sess1")
	resolved, err := server.resolvePath(sessionDir, false)
	if err != nil {
		t.Fatalf("expected blade_home path to resolve: %v", err)
	}
	if resolved != sessionDir {
		t.Fatalf("mismatch: got %q want %q", resolved, sessionDir)
	}

	// workspace 下的路径也能解析
	wsFile := filepath.Join(workspace, "hello.txt")
	resolved, err = server.resolvePath(wsFile, false)
	if err != nil {
		t.Fatalf("expected workspace path to resolve: %v", err)
	}
	if resolved != wsFile {
		t.Fatalf("mismatch: got %q want %q", resolved, wsFile)
	}

	// 其他绝对路径仍被拒绝
	if _, err := server.resolvePath("/etc/passwd", false); err == nil {
		t.Fatal("expected /etc/passwd to be rejected")
	}
}

func TestWriteResponseFramesPayloadWithLengthPrefix(t *testing.T) {
	var buf bytes.Buffer
	resp := response{
		OK:     true,
		Result: map[string]string{"output": string(bytes.Repeat([]byte("x"), 70*1024))},
	}

	if err := writeResponse(&buf, resp); err != nil {
		t.Fatal(err)
	}
	if buf.Len() < 5 {
		t.Fatalf("expected framed payload, got %d bytes", buf.Len())
	}

	payloadSize := binary.BigEndian.Uint32(buf.Bytes()[:4])
	payload := buf.Bytes()[4:]
	if int(payloadSize) != len(payload) {
		t.Fatalf("payload size mismatch: header=%d actual=%d", payloadSize, len(payload))
	}

	var decoded response
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.OK {
		t.Fatalf("expected ok response, got %+v", decoded)
	}
}

func TestLoadOrCreateMachineIDPersistsID(t *testing.T) {
	bladeHome := t.TempDir()

	first, err := loadOrCreateMachineID(bladeHome)
	if err != nil {
		t.Fatalf("create machine id: %v", err)
	}
	if first == "" {
		t.Fatal("expected generated machine id")
	}

	path := filepath.Join(bladeHome, daemonMachineIDFile)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read persisted machine id: %v", err)
	}
	if string(data) != first+"\n" {
		t.Fatalf("persisted machine id = %q, want %q", string(data), first+"\n")
	}

	second, err := loadOrCreateMachineID(bladeHome)
	if err != nil {
		t.Fatalf("load machine id: %v", err)
	}
	if second != first {
		t.Fatalf("machine id changed: first=%q second=%q", first, second)
	}
}

func TestRunRejectsConfigWithoutListenChannel(t *testing.T) {
	if err := Run(context.Background(), Config{Workspace: t.TempDir(), Home: t.TempDir()}); err == nil {
		t.Fatal("expected an error when neither unix socket nor TCP is configured")
	}
}

// The runner daemon only needs its TCP execution channel. Starting it without a
// socket path must not create any unix socket, so a stale socket on the bind
// mount can never break the next start.
func TestRunTCPOnlyDoesNotCreateUnixSocket(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "blade-daemon.sock")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{
			TCPListen: "127.0.0.1:0",
			Token:     "token",
			Workspace: t.TempDir(),
			Home:      t.TempDir(),
		})
	}()

	// Give the runner a moment to reach its accept loop, then confirm no socket
	// file appeared and that cancellation stops it cleanly.
	time.Sleep(200 * time.Millisecond)
	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("unexpected unix socket at %s: %v", socketPath, err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("daemon stopped with error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("daemon did not stop after cancellation")
	}
}

package daemonrpc

import (
	"encoding/json"
	"testing"
)

// These fixed JSON bytes come from the map/struct encodings at 900fa70df:
// ba/internal/runner/execution and blade-cli/internal/daemon. Do not regenerate
// them from these shared types: they are the pre-migration wire contract.
func TestWireBytes(t *testing.T) {
	zero, size, next, exit := int64(0), int64(3), int64(3), 7
	content, ok := "YWJj", true
	cases := []struct {
		name  string
		value any
		wire  string
	}{
		{MethodSessionRuntimeFence, RuntimeFenceParams{Action: "open"}, `{"action":"open"}`},
		{MethodPrepareExecution, ExecutionIDParams{ExecutionID: "e"}, `{"execution_id":"e"}`},
		{MethodExecuteCommand, ExecuteCommandParams{AgentAccess: true, Command: "echo abc", Cwd: "/w", Env: map[string]string{"LANG": "C"}, ExecutionID: "e", MaxOutputBytes: 100, TimeoutSec: 1.5}, `{"agent_access":true,"command":"echo abc","cwd":"/w","env":{"LANG":"C"},"execution_id":"e","max_output_bytes":100,"timeout_sec":1.5}`},
		{"command-null-env", ExecuteCommandParams{AgentAccess: true, Command: "true", Cwd: "", ExecutionID: "e", MaxOutputBytes: 100}, `{"agent_access":true,"command":"true","cwd":"","env":null,"execution_id":"e","max_output_bytes":100,"timeout_sec":0}`},
		{MethodCancelExecution, ExecutionIDParams{ExecutionID: "e"}, `{"execution_id":"e"}`},
		{MethodReadFile, ReadFileParams{AgentAccess: true, MaxBytes: 0, Path: "/w/a"}, `{"agent_access":true,"max_bytes":0,"path":"/w/a"}`},
		{"attachment-read", ReadFileParams{MaxBytes: 10, Path: "/w/a", Root: "/w"}, `{"agent_access":false,"max_bytes":10,"path":"/w/a","root":"/w"}`},
		{MethodReadText, TextReadParams{AgentAccess: true, Limit: 10, Path: "/w/a"}, `{"agent_access":true,"limit":10,"offset":0,"path":"/w/a"}`},
		{MethodReadFileChunk, FileChunkParams{AgentAccess: true, Length: 3, Offset: &zero, Path: "/w/a"}, `{"agent_access":true,"length":3,"offset":0,"path":"/w/a"}`},
		{"later-read-chunk", FileChunkParams{AgentAccess: true, Length: 3, ModifiedNS: "123", Offset: &next, Path: "/w/a", TotalSize: &size}, `{"agent_access":true,"length":3,"modified_ns":"123","offset":3,"path":"/w/a","total_size":3}`},
		{MethodListDir, PathParams{AgentAccess: true, Path: "/w"}, `{"agent_access":true,"path":"/w"}`},
		{MethodPathInfo, PathParams{AgentAccess: true, Path: "/w/a"}, `{"agent_access":true,"path":"/w/a"}`},
		{MethodBeginFileWrite, BeginFileWriteParams{AgentAccess: true, Path: "/w/a", SHA256: "hash", Size: &size, Tags: []string{"plan"}}, `{"agent_access":true,"path":"/w/a","sha256":"hash","size":3,"tags":["plan"]}`},
		{"workspace-write", BeginFileWriteParams{Path: "/w/a", Root: "/w", SHA256: "hash", Size: &zero}, `{"agent_access":false,"path":"/w/a","root":"/w","sha256":"hash","size":0}`},
		{MethodWriteFileChunk, FileWriteChunkParams{ContentBase64: content, Offset: &zero, WriteID: "u"}, `{"content_base64":"YWJj","offset":0,"write_id":"u"}`},
		{MethodCommitFileWrite, WriteIDParams{WriteID: "u"}, `{"write_id":"u"}`},
		{MethodAbortFileWrite, WriteIDParams{WriteID: "u"}, `{"write_id":"u"}`},
		{"fence-result", RuntimeFenceResult{RuntimeGeneration: 1, RuntimeSessionID: "s", State: "open"}, `{"runtime_generation":1,"runtime_session_id":"s","state":"open"}`},
		{"fence-cleanup", RuntimeFenceResult{Cleaned: true, RuntimeGeneration: 1, RuntimeSessionID: "s", State: "closed"}, `{"cleaned":true,"runtime_generation":1,"runtime_session_id":"s","state":"closed"}`},
		{"prepare-result", PrepareExecutionResult{Prepared: true}, `{"prepared":true}`},
		{"command-result", CommandResult{ExitCode: &exit, Output: "abc"}, `{"exit_code":7,"output":"abc","timed_out":false,"truncated":false}`},
		{"command-null-exit", CommandResult{TimedOut: true, Truncated: true}, `{"exit_code":null,"output":"","timed_out":true,"truncated":true}`},
		{"cancel-tcp", CancelStopResult{Stopped: true}, `{"stopped":true}`},
		{"cancel-dispatch", CancelResult{Cancelled: false}, `{"cancelled":false}`},
		{"read-result", ReadFileResult{Content: content}, `{"content_base64":"YWJj"}`},
		{"text-result", TextPage{Content: "abc", ContentChars: 3, TotalLines: 1, Checksum: "md5"}, `{"content":"abc","content_chars":3,"total_lines":1,"checksum":"md5"}`},
		{"chunk-result-first", FileChunkResult{Offset: &zero, TotalSize: &size, ModifiedNS: "123", Content: &content, SHA256: "hash"}, `{"offset":0,"total_size":3,"modified_ns":"123","content_base64":"YWJj","sha256":"hash"}`},
		{"chunk-result-later", FileChunkResult{Offset: &next, TotalSize: &size, ModifiedNS: "123", Content: &content}, `{"offset":3,"total_size":3,"modified_ns":"123","content_base64":"YWJj"}`},
		{"list-result", []FileEntry{{Name: "a", Size: 3, CreatedAt: 1.5}}, `[{"name":"a","is_dir":false,"size":3,"created_at":1.5}]`},
		{"list-empty", []FileEntry{}, `[]`},
		{"path-missing", PathInfo{CanonicalPath: "/w/a"}, `{"canonical_path":"/w/a","exists":false,"is_dir":false}`},
		{"path-empty", PathInfo{CanonicalPath: "/w/a", Exists: true, Size: &zero}, `{"canonical_path":"/w/a","exists":true,"is_dir":false,"size":0}`},
		{"begin-result", BeginFileWriteResult{WriteID: "u"}, `{"write_id":"u"}`},
		{"write-result", WriteChunkResult{NextOffset: &next}, `{"next_offset":3}`},
		{"commit-result", CommitFileWriteResult{Written: false}, `{"written":false}`},
		{"abort-result", AbortFileWriteResult{Aborted: true}, `{"aborted":true}`},
		{"tcp-request", TCPRequest[any]{ID: "r", Token: "test", Method: MethodPrepareExecution, Params: ExecutionIDParams{ExecutionID: "e"}}, `{"id":"r","method":"prepare_execution","params":{"execution_id":"e"},"token":"test"}`},
		{"tcp-null-params", TCPRequest[any]{ID: "r", Method: MethodReadFile, Token: "test"}, `{"id":"r","method":"read_file","params":null,"token":"test"}`},
		{"tcp-output", TCPFrame[any]{ID: "r", Type: FrameOutput, Data: content}, `{"id":"r","type":"output","data_base64":"YWJj"}`},
		{"tcp-result", TCPFrame[any]{ID: "r", Type: FrameResult, OK: &ok, Result: PrepareExecutionResult{Prepared: true}}, `{"id":"r","type":"result","ok":true,"result":{"prepared":true}}`},
		{"tcp-error", TCPFrame[any]{ID: "r", Type: FrameResult, Error: "same error", Code: "bad_params"}, `{"id":"r","type":"result","error":"same error","code":"bad_params"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := json.Marshal(tc.value)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.wire {
				t.Fatalf("wire bytes changed:\n got %s\nwant %s", got, tc.wire)
			}
		})
	}
}

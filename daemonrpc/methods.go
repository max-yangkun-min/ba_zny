// Package daemonrpc owns the wire contract shared by the runner and daemon.
package daemonrpc

const (
	MethodSessionRuntimeFence = "session_runtime_fence"
	MethodPrepareExecution    = "prepare_execution"
	MethodExecuteCommand      = "execute_command"
	MethodCancelExecution     = "cancel_execution"
	MethodReadFile            = "read_file"
	MethodReadText            = "read_text"
	MethodReadFileChunk       = "read_file_chunk"
	MethodListDir             = "list_dir"
	MethodPathInfo            = "path_info"
	MethodBeginFileWrite      = "begin_file_write"
	MethodWriteFileChunk      = "write_file_chunk"
	MethodCommitFileWrite     = "commit_file_write"
	MethodAbortFileWrite      = "abort_file_write"
	FrameOutput               = "output"
	FrameResult               = "result"
)

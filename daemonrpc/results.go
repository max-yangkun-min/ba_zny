package daemonrpc

type CommandResult struct {
	ExitCode  *int   `json:"exit_code"`
	Output    string `json:"output"`
	TimedOut  bool   `json:"timed_out"`
	Truncated bool   `json:"truncated"`
}
type TextPage struct {
	Content      string `json:"content"`
	ContentChars int    `json:"content_chars"`
	TotalLines   int    `json:"total_lines"`
	Checksum     string `json:"checksum"`
}
type FileEntry struct {
	Name      string  `json:"name"`
	IsDir     bool    `json:"is_dir"`
	Size      int64   `json:"size"`
	CreatedAt float64 `json:"created_at"`
}
type PathInfo struct {
	CanonicalPath string `json:"canonical_path"`
	Exists        bool   `json:"exists"`
	IsDir         bool   `json:"is_dir"`
	Size          *int64 `json:"size,omitempty"`
}

// Required pointers preserve the runner's missing-field validation.
type FileChunkResult struct {
	Offset     *int64  `json:"offset"`
	TotalSize  *int64  `json:"total_size"`
	ModifiedNS string  `json:"modified_ns"`
	Content    *string `json:"content_base64"`
	SHA256     string  `json:"sha256,omitempty"`
}
type ReadFileResult struct {
	Content string `json:"content_base64"`
}
type BeginFileWriteResult struct {
	WriteID string `json:"write_id"`
}
type WriteChunkResult struct {
	NextOffset *int64 `json:"next_offset"`
}
type CommitFileWriteResult struct {
	Written bool `json:"written"`
}
type AbortFileWriteResult struct {
	Aborted bool `json:"aborted"`
}
type PrepareExecutionResult struct {
	Prepared bool `json:"prepared"`
}

// TCP waits for termination; dispatch only acknowledges cancellation.
type CancelStopResult struct {
	Stopped bool `json:"stopped"`
}
type CancelResult struct {
	Cancelled bool `json:"cancelled"`
}
type RuntimeFenceResult struct {
	Cleaned           bool   `json:"cleaned,omitempty"`
	RuntimeGeneration int64  `json:"runtime_generation"`
	RuntimeSessionID  string `json:"runtime_session_id"`
	State             string `json:"state"`
}

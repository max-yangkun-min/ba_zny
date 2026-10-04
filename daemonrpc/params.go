package daemonrpc

// Scope is injected by the desktop bridge. Admission logic stays in daemon.
type RuntimeScope struct {
	RuntimeSessionID  string `json:"runtime_session_id,omitempty"`
	RuntimeGeneration int64  `json:"runtime_generation,omitempty"`
}

// Field order preserves the runner's former map encoding, including false access.
type PathParams struct {
	AgentAccess bool   `json:"agent_access"`
	Path        string `json:"path"`
	Root        string `json:"root,omitempty"`
}
type ReadFileParams struct {
	AgentAccess bool   `json:"agent_access"`
	MaxBytes    int64  `json:"max_bytes"`
	Path        string `json:"path"`
	Root        string `json:"root,omitempty"`
}
type TextReadParams struct {
	AgentAccess bool   `json:"agent_access"`
	Limit       int    `json:"limit"`
	Offset      int    `json:"offset"`
	Path        string `json:"path"`
	Root        string `json:"root,omitempty"`
}
type FileChunkParams struct {
	AgentAccess bool   `json:"agent_access"`
	Length      int    `json:"length"`
	ModifiedNS  string `json:"modified_ns,omitempty"`
	Offset      *int64 `json:"offset"`
	Path        string `json:"path"`
	Root        string `json:"root,omitempty"`
	TotalSize   *int64 `json:"total_size,omitempty"`
}
type ExecuteCommandParams struct {
	AgentAccess    bool              `json:"agent_access"`
	Command        string            `json:"command"`
	Cwd            string            `json:"cwd"`
	Env            map[string]string `json:"env"`
	ExecutionID    string            `json:"execution_id"`
	MaxOutputBytes int               `json:"max_output_bytes,omitempty"`
	TimeoutSec     float64           `json:"timeout_sec"`
}
type ExecutionIDParams struct {
	ExecutionID string `json:"execution_id"`
}
type BeginFileWriteParams struct {
	AgentAccess bool     `json:"agent_access"`
	Path        string   `json:"path"`
	Root        string   `json:"root,omitempty"`
	SHA256      string   `json:"sha256"`
	Size        *int64   `json:"size"`
	Tags        []string `json:"tags,omitempty"`
}
type FileWriteChunkParams struct {
	ContentBase64 string `json:"content_base64"`
	Offset        *int64 `json:"offset"`
	WriteID       string `json:"write_id"`
}
type WriteIDParams struct {
	WriteID string `json:"write_id"`
}
type RuntimeFenceParams struct {
	Action     string  `json:"action"`
	TimeoutSec float64 `json:"timeout_sec,omitempty"`
}

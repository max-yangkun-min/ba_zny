package execution

import (
	"context"
	"errors"
	"time"
)

// These errors describe what the runner can safely conclude about an operation.
var ErrDisconnected = errors.New("execution environment disconnected")
var ErrStopUnconfirmed = errors.New("command may still be running")
var ErrResultUnknown = errors.New("command result unknown")

type Command struct {
	Text    string
	CWD     string
	Env     map[string]string
	Timeout time.Duration
}

type CommandResult struct {
	Output    string `json:"output"`
	ExitCode  *int   `json:"exit_code"`
	TimedOut  bool   `json:"timed_out"`
	Truncated bool   `json:"truncated"`
}

type FileEntry struct {
	Name      string  `json:"name"`
	IsDir     bool    `json:"is_dir"`
	Size      int64   `json:"size"`
	CreatedAt float64 `json:"created_at"`
}

type FileInfo struct {
	Exists        bool   `json:"exists"`
	IsDir         bool   `json:"is_dir"`
	Size          int64  `json:"size"`
	CanonicalPath string `json:"canonical_path"`
}

// Environment belongs to one session. Execute streams decoded bytes and only
// returns a deadline error after the command has been confirmed stopped.
// Otherwise it returns ErrStopUnconfirmed or ErrDisconnected; callers must
// interrupt the run instead of starting another step.
type Environment interface {
	EnsureRunning(context.Context) error
	Execute(context.Context, Command, func([]byte)) (CommandResult, error)
	ReadFile(context.Context, string, int) ([]byte, error)
	ReadFileStream(context.Context, string) (*FileStream, error)
	ReadText(context.Context, string, int, int) (TextPage, error)
	ReadWorkspaceFile(context.Context, string, string, int) ([]byte, error)
	WriteFile(context.Context, string, []byte, ...string) error
	WriteWorkspaceFile(context.Context, string, string, []byte, ...string) error
	List(context.Context, string) ([]FileEntry, error)
	Stat(context.Context, string) (FileInfo, error)
	Close() error
}

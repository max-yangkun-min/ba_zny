package execution

import (
	"bytes"
	"context"
	"errors"
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/filestore"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"golang.org/x/text/encoding/unicode"
)

// ErrCommandUnsupported is returned by Execute in an environment that has files
// but no shell.
//
// It is a distinct error rather than a generic failure because the caller has to
// be able to tell "this deployment cannot run commands" from "the sandbox is
// unreachable". The first is a permanent property of the session, the second is
// worth retrying. The message tells the model what to do instead, because a
// bare failure invites it to retry the same call.
var ErrCommandUnsupported = errors.New("当前会话没有可执行命令的环境；请改用读写文件和平台工具完成任务")

// liteEnvironment serves a session that owns a directory and nothing else.
//
// There is no container: reads and writes go to the file service, which resolves
// the caller's user root on a shared mount. Every filesystem call is therefore an
// RPC, and the two properties that follow from it are deliberate:
//
//   - no streaming reads. A stream would turn one file into many round trips,
//     which is the opposite of what this runtime is for.
//   - every failure is classified. A stalled mount must not look like a missing
//     file, or a model will write the file it could not read.
// Files is the file backend a lite session works through.
//
// It is an interface so the same environment can be served by an in-process
// store or by the file service over HTTP. Both must classify failures the same
// way: a timeout is unavailable, never not-found, because a model that is told a
// file is missing will write over it.
type Files interface {
	Read(ctx context.Context, logical string, limit int64) ([]byte, error)
	Write(ctx context.Context, logical string, data []byte, expectedVersion string) (filestore.Info, error)
	Stat(ctx context.Context, logical string) (filestore.Info, error)
	List(ctx context.Context, logical string) ([]filestore.Entry, error)
	Remove(ctx context.Context, logical string) error
}

type liteEnvironment struct {
	files Files
	// root is the logical root the model sees, normally "/". Paths handed to the
	// environment may be absolute filesystem paths in the sandbox vocabulary, so
	// they are re-rooted here rather than passed through.
	root string
}

// NewLite returns an Environment backed by the file service.
func NewLite(files Files) (Environment, error) {
	if files == nil {
		return nil, errors.New("lite environment requires a file service client")
	}
	return &liteEnvironment{files: files, root: "/"}, nil
}

// logical maps a path the tools produce to one the file service accepts.
//
// Tools work in the sandbox vocabulary: "/root/work/report.md", or a path under
// the session workspace. The lite runtime has one root per user, so a leading
// workspace prefix is stripped and everything else is taken relative to the user
// root. A path that still climbs out is refused instead of being clamped.
func (e *liteEnvironment) logical(name string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", &filestore.Error{Code: filestore.CodeInvalid, Message: "path is required"}
	}
	trimmed = strings.ReplaceAll(trimmed, "\\", "/")
	for _, part := range strings.Split(trimmed, "/") {
		if part == ".." {
			return "", filestore.ErrForbidden
		}
	}
	cleaned := path.Clean("/" + trimmed)
	if e.root != "" && e.root != "/" {
		if cleaned == e.root {
			cleaned = "/"
		} else if strings.HasPrefix(cleaned, e.root+"/") {
			cleaned = strings.TrimPrefix(cleaned, e.root)
		}
	}
	return cleaned, nil
}

func (e *liteEnvironment) EnsureRunning(context.Context) error { return nil }

func (e *liteEnvironment) Close() error { return nil }

// Execute always fails. Returning a result instead would let a model believe a
// command ran and read the empty output as success.
func (e *liteEnvironment) Execute(ctx context.Context, cmd Command, output func([]byte)) (CommandResult, error) {
	return CommandResult{}, ErrCommandUnsupported
}

func (e *liteEnvironment) ReadFile(ctx context.Context, name string, maxBytes int) ([]byte, error) {
	logical, err := e.logical(name)
	if err != nil {
		return nil, err
	}
	return e.files.Read(ctx, logical, int64(maxBytes))
}

// ReadFileStream is unsupported: the file service moves whole files in one call.
func (e *liteEnvironment) ReadFileStream(ctx context.Context, name string) (*FileStream, error) {
	return nil, &filestore.Error{Code: filestore.CodeInvalid, Message: "streaming reads are not available in this session"}
}

// ReadText returns one display page. The whole file is read because the file
// service has no ranged read; the page itself is bounded by ReadTextPage.
func (e *liteEnvironment) ReadText(ctx context.Context, name string, offset, limit int) (TextPage, error) {
	logical, err := e.logical(name)
	if err != nil {
		return TextPage{}, err
	}
	data, err := e.files.Read(ctx, logical, maxTextBytes)
	if err != nil {
		return TextPage{}, err
	}
	decoded, err := unicode.UTF8.NewDecoder().Bytes(data)
	if err != nil {
		// Undecodable bytes are a property of the file, not an outage: fall back
		// to the raw bytes so the model still sees something to work with.
		decoded = data
	}
	return textPage(decoded, offset, limit)
}

func (e *liteEnvironment) ReadWorkspaceFile(ctx context.Context, name, root string, maxBytes int) ([]byte, error) {
	return e.ReadFile(ctx, name, maxBytes)
}

func (e *liteEnvironment) WriteFile(ctx context.Context, name string, data []byte, tags ...string) error {
	logical, err := e.logical(name)
	if err != nil {
		return err
	}
	_, err = e.files.Write(ctx, logical, data, "")
	return err
}

func (e *liteEnvironment) WriteWorkspaceFile(ctx context.Context, name, root string, data []byte, tags ...string) error {
	return e.WriteFile(ctx, name, data, tags...)
}

func (e *liteEnvironment) List(ctx context.Context, name string) ([]FileEntry, error) {
	logical, err := e.logical(name)
	if err != nil {
		return nil, err
	}
	entries, err := e.files.List(ctx, logical)
	if err != nil {
		return nil, err
	}
	converted := make([]FileEntry, 0, len(entries))
	for _, entry := range entries {
		converted = append(converted, FileEntry{
			Name: entry.Name, IsDir: entry.IsDir, Size: entry.Size, CreatedAt: entry.ModTime,
		})
	}
	return converted, nil
}

// Stat reports whether the path exists.
func (e *liteEnvironment) Stat(ctx context.Context, name string) (FileInfo, error) {
	logical, err := e.logical(name)
	if err != nil {
		return FileInfo{}, err
	}
	info, err := e.files.Stat(ctx, logical)
	if err != nil {
		return FileInfo{}, err
	}
	return FileInfo{
		Exists: info.Exists, IsDir: info.IsDir, Size: info.Size, CanonicalPath: logical,
	}, nil
}

// RemoveWorkspaceFile and ListWorkspaceFiles satisfy the workspace interfaces
// used by the replay and checkpoint paths, so those paths work here too.
func (e *liteEnvironment) RemoveWorkspaceFile(ctx context.Context, name, root string) error {
	logical, err := e.logical(name)
	if err != nil {
		return err
	}
	info, err := e.files.Stat(ctx, logical)
	if err != nil {
		return err
	}
	if !info.Exists {
		return nil
	}
	if info.IsDir {
		return &filestore.Error{Code: filestore.CodeInvalid, Message: "recorded file is now a directory"}
	}
	return e.files.Remove(ctx, logical)
}

func (e *liteEnvironment) ListWorkspaceFiles(ctx context.Context, name, root string) ([]FileEntry, error) {
	return e.List(ctx, name)
}

// maxTextBytes bounds a text read. It matches the Read tool's own threshold, so
// a file that the model could see in a sandbox is still visible here.
const maxTextBytes = 20 << 20

// textPage renders one page through the shared formatter.
//
// Reusing daemonrpc.ReadTextPage is not a convenience: it owns the line-number
// prefix, the per-line and per-page character caps and the checksum. A second
// implementation here would drift from the sandbox output, and the model would
// see a different file depending on which runtime served the session.
func textPage(data []byte, offset, limit int) (TextPage, error) {
	return daemonrpc.ReadTextPage(bytes.NewReader(data), offset, limit)
}

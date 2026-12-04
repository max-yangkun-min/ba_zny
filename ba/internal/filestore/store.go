package filestore

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Entry describes one directory member in the logical vocabulary.
type Entry struct {
	Name    string  `json:"name"`
	IsDir   bool    `json:"is_dir"`
	Size    int64   `json:"size"`
	ModTime float64 `json:"mod_time"`
}

// Info describes one path.
type Info struct {
	Exists bool  `json:"exists"`
	IsDir  bool  `json:"is_dir"`
	Size   int64 `json:"size"`
	// Version changes when the file content changes. Callers use it to notice
	// that what they read is no longer what is on disk; it is not a lock.
	Version string `json:"version"`
}

// Store performs file operations under one resolved user root.
//
// It does no caching: a cache in front of NFS would return stale contents to a
// model that just wrote the file, and the only way to invalidate it is the same
// stat the read already costs.
type Store struct {
	root string
	// ReadLimit bounds one read. Zero means the caller's limit applies.
	ReadLimit int64
}

// NewStore builds a store for an already resolved absolute root.
func NewStore(root string) (*Store, error) {
	if !filepath.IsAbs(root) {
		return nil, Errorf(CodeInvalid, "store root must be absolute")
	}
	return &Store{root: root}, nil
}

// Root is the resolved user root. It is for the service's own bookkeeping and
// must not be sent to a caller.
func (s *Store) Root() string { return s.root }

// path resolves one logical path, refusing escapes.
func (s *Store) path(logical string) (string, error) {
	return Resolve(s.root, logical)
}

// Read returns the file contents, refusing files larger than limit.
func (s *Store) Read(ctx context.Context, logical string, limit int64) ([]byte, error) {
	full, err := s.path(logical)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, Classify(err)
	}
	info, err := os.Stat(full)
	if err != nil {
		return nil, Classify(err)
	}
	if info.IsDir() {
		return nil, Errorf(CodeInvalid, "path is a directory")
	}
	if limit > 0 && info.Size() > limit {
		return nil, Errorf(CodeTooLarge, "file is %d bytes, limit is %d", info.Size(), limit)
	}
	// The file may grow between the stat and the read; ReadLimited keeps the
	// bound honest instead of trusting the earlier size.
	file, err := os.Open(full)
	if err != nil {
		return nil, Classify(err)
	}
	defer file.Close()
	reader := io.Reader(file)
	if limit > 0 {
		reader = io.LimitReader(file, limit+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, Classify(err)
	}
	if limit > 0 && int64(len(data)) > limit {
		return nil, Errorf(CodeTooLarge, "file exceeds read limit of %d bytes", limit)
	}
	return data, nil
}

// Write replaces the file contents atomically.
//
// The temporary file lives in the same directory so the rename stays on one
// filesystem; a rename across NFS exports fails with EXDEV, and a partial
// in-place write would leave a half-written file behind on failure.
//
// An empty expectedVersion writes unconditionally. Otherwise the write is a
// compare-and-set and fails with CodeConflict when the file changed since that
// version: the lite and sandbox runtimes share one root, so a blind overwrite
// would discard work the other side just did.
func (s *Store) Write(ctx context.Context, logical string, data []byte, expectedVersion string) (Info, error) {
	if expectedVersion != "" {
		current, err := s.Stat(ctx, logical)
		if err != nil {
			return Info{}, err
		}
		if current.Exists && current.Version != expectedVersion {
			return Info{}, Errorf(CodeConflict, "file changed since it was read")
		}
	}
	full, err := s.path(logical)
	if err != nil {
		return Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return Info{}, Classify(err)
	}
	dir := filepath.Dir(full)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Info{}, Classify(err)
	}
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(full)+".*.tmp")
	if err != nil {
		return Info{}, Classify(err)
	}
	name := temporary.Name()
	cleanup := func() { _ = os.Remove(name) }
	if _, err := temporary.Write(data); err != nil {
		temporary.Close()
		cleanup()
		return Info{}, Classify(err)
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		cleanup()
		return Info{}, Classify(err)
	}
	if err := temporary.Close(); err != nil {
		cleanup()
		return Info{}, Classify(err)
	}
	if err := os.Chmod(name, 0o644); err != nil {
		cleanup()
		return Info{}, Classify(err)
	}
	if err := os.Rename(name, full); err != nil {
		cleanup()
		return Info{}, Classify(err)
	}
	return s.Stat(ctx, logical)
}

// Stat reports whether the path exists and its version.
//
// A missing path is a successful answer with Exists=false, not an error: the
// caller asked a question and got an answer. Errors here mean the store could
// not answer at all.
func (s *Store) Stat(ctx context.Context, logical string) (Info, error) {
	full, err := s.path(logical)
	if err != nil {
		return Info{}, err
	}
	if err := ctx.Err(); err != nil {
		return Info{}, Classify(err)
	}
	info, err := os.Stat(full)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return Info{}, nil
		}
		return Info{}, Classify(err)
	}
	return describe(info), nil
}

func describe(info os.FileInfo) Info {
	return Info{
		Exists:  true,
		IsDir:   info.IsDir(),
		Size:    info.Size(),
		Version: version(info),
	}
}

// version is modification time plus size in nanoseconds. It changes when a
// write lands and costs no extra syscall because the caller already has the
// FileInfo. A same-size rewrite inside one filesystem timestamp tick is not
// detected; callers that need that must compare content.
func version(info os.FileInfo) string {
	return fileVersion(info)
}

// List returns directory members sorted by name.
func (s *Store) List(ctx context.Context, logical string) ([]Entry, error) {
	full, err := s.path(logical)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, Classify(err)
	}
	items, err := os.ReadDir(full)
	if err != nil {
		return nil, Classify(err)
	}
	entries := make([]Entry, 0, len(items))
	for _, item := range items {
		info, infoErr := item.Info()
		if infoErr != nil {
			// A file removed between ReadDir and Info is normal under
			// concurrency; the directory listing simply does not include it.
			if errors.Is(infoErr, os.ErrNotExist) {
				continue
			}
			return nil, Classify(infoErr)
		}
		entries = append(entries, Entry{
			Name: item.Name(), IsDir: item.IsDir(), Size: info.Size(), ModTime: modTime(info),
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	return entries, nil
}

// Remove deletes one file. Directories are refused: a model deleting a tree by
// accident is not recoverable, and the lite runtime has no undo.
func (s *Store) Remove(ctx context.Context, logical string) error {
	full, err := s.path(logical)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return Classify(err)
	}
	info, err := os.Stat(full)
	if err != nil {
		return Classify(err)
	}
	if info.IsDir() {
		return Errorf(CodeInvalid, "path is a directory")
	}
	return Classify(os.Remove(full))
}

// Redact removes the root from a message about to leave the service.
func (s *Store) Redact(message string) string {
	message = strings.ReplaceAll(message, s.root, "")
	return strings.TrimPrefix(message, string(filepath.Separator))
}

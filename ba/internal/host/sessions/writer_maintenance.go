package sessions

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// ImportAsset streams an archived history asset under the held writer lock.
func (w *Writer) ImportAsset(name string, data io.Reader) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return os.ErrClosed
	}
	name = filepath.ToSlash(name)
	if path.Clean(name) != name || !filepath.IsLocal(name) || strings.Contains(name, "\\") || (!strings.HasPrefix(name, "media/") && !strings.HasPrefix(name, "tool-results/") && !strings.HasPrefix(name, "run-spec-fields/")) || strings.HasSuffix(name, ".lock") {
		return ErrPathOutsideRoot
	}
	if strings.HasPrefix(name, "run-spec-fields/") {
		digest := strings.TrimSuffix(strings.TrimPrefix(name, "run-spec-fields/"), ".json")
		if name != "run-spec-fields/"+digest+".json" || !frozenDigest.MatchString(digest) {
			return ErrPathOutsideRoot
		}
		raw, err := io.ReadAll(data)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(raw)
		if hex.EncodeToString(sum[:]) != digest || !json.Valid(raw) {
			return errors.New("invalid imported frozen run field")
		}
		data = strings.NewReader(string(raw))
	}
	parts := strings.Split(name, "/")
	for i := 1; i < len(parts); i++ {
		path := strings.Join(parts[:i], "/")
		if err := w.root.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := w.root.Lstat(path)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return ErrPathOutsideRoot
		}
	}
	return atomicImageWriteReader(w.root, name, data)
}

// ClearContents keeps the sidecar inode and directory alive for lock waiters.
// keepLog preserves the previous sequence high water during reset/import.
func (w *Writer) ClearContents(keepLog bool) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return os.ErrClosed
	}
	dir, err := w.root.Open(".")
	if err != nil {
		return err
	}
	names, err := dir.Readdirnames(-1)
	dir.Close()
	if err != nil {
		return err
	}
	for _, name := range names {
		if name == ".session.jsonl.lock" || (keepLog && name == "session.jsonl") {
			continue
		}
		if err := removeHistoryTree(w.root, name); err != nil {
			return err
		}
	}
	return syncRootDir(w.root)
}

func (w *Writer) externalizeImages(entry Entry) (Entry, error) {
	data, err := json.Marshal(entry)
	if err != nil {
		return entry, err
	}
	if hasInlineImages(data, w.sessionID) {
		data, err = convertImageHistory(w.root, data, w.sessionID)
		if err != nil {
			return entry, err
		}
		if err = json.Unmarshal(data, &entry); err != nil {
			return entry, err
		}
	}
	return entry, nil
}

func (w *Writer) externalizeEntry(entry Entry) (Entry, error) {
	entry, err := w.externalizeImages(entry)
	if err != nil {
		return entry, err
	}
	if !externalizedKind(entry.Kind) || len(entry.Message) == 0 {
		return entry, nil
	}
	var message map[string]json.RawMessage
	if err := json.Unmarshal(entry.Message, &message); err != nil {
		return entry, err
	}
	var content string
	if json.Unmarshal(message["content"], &content) != nil || len(content) <= 10*1024 || strings.HasPrefix(content, "__FILE__:") {
		return entry, nil
	}
	digest := sha256.Sum256([]byte(content))
	name := hex.EncodeToString(digest[:]) + ".txt"
	if err := w.root.Mkdir("tool-results", 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return entry, err
	}
	if err := atomicImageWrite(w.root, "tool-results/"+name, []byte(content)); err != nil {
		return entry, err
	}
	message["content"], _ = json.Marshal("__FILE__:" + name)
	entry.Message, err = json.Marshal(message)
	return entry, err
}

// AppendExternalized is used by server-originated records, preserving the
// existing Python image and large-result storage shape at the owning writer.
func (w *Writer) AppendExternalized(ctx context.Context, entry Entry) (Entry, error) {
	w.mu.Lock()
	if w.closed || w.failed {
		w.mu.Unlock()
		return Entry{}, os.ErrClosed
	}
	entry, err := w.externalizeEntry(entry)
	w.mu.Unlock()
	if err != nil {
		return Entry{}, err
	}
	return w.Append(ctx, entry)
}

// AppendImages normalizes persisted image assets while retaining literal text
// for the runner's same-step model context. Large-result archival remains the
// compaction policy; __FILE__ references must not leak into in-memory prompts.
func (w *Writer) AppendImages(ctx context.Context, entry Entry) (Entry, error) {
	w.mu.Lock()
	if w.closed || w.failed {
		w.mu.Unlock()
		return Entry{}, os.ErrClosed
	}
	entry, err := w.externalizeImages(entry)
	w.mu.Unlock()
	if err != nil {
		return Entry{}, err
	}
	return w.Append(ctx, entry)
}

// AppendImagesBatch uses the same normalization as AppendImages for each record.
func (w *Writer) AppendImagesBatch(ctx context.Context, entries []Entry) ([]Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	normalized := make([]Entry, len(entries))
	for i, entry := range entries {
		var err error
		normalized[i], err = w.externalizeImages(entry)
		if err != nil {
			return nil, err
		}
	}
	return w.appendBatchLocked(ctx, normalized)
}

func removeHistoryTree(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return root.Remove(name)
	}
	dir, err := root.Open(name)
	if err != nil {
		return err
	}
	children, readErr := dir.ReadDir(-1)
	closeErr := dir.Close()
	if readErr != nil {
		return readErr
	}
	if closeErr != nil {
		return closeErr
	}
	for _, child := range children {
		if err = removeHistoryTree(root, filepath.Join(name, child.Name())); err != nil {
			return err
		}
	}
	return root.Remove(name)
}

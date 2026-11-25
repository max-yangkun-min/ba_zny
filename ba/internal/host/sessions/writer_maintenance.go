package sessions

import (
	"bytes"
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
	result, toolResult := strings.CutPrefix(name, toolResultDir+"/")
	if toolResult && !validToolResultName(result) {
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
	return atomicImageWriteTo(w.root, name, func(dst io.Writer) error {
		if toolResult {
			return copyToolResult(dst, data, toolResultDigest(result))
		}
		_, err := io.Copy(dst, data)
		return err
	})
}

// ClearContents keeps the sidecar inode and directory alive for lock waiters.
// keepLog preserves the previous sequence high water during reset/import.
func (w *Writer) ClearContents(keepLog bool) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return os.ErrClosed
	}
	if err := removeWindowCheckpoint(w.root); err != nil {
		return err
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
	return w.externalizeText(entry)
}

func (w *Writer) externalizeText(entry Entry) (Entry, error) {
	if !externalizedKind(entry.Kind) || len(entry.Message) <= 10*1024 {
		return entry, nil
	}
	start, end, ok := objectFieldRange(entry.Message, "content")
	var content string
	if !ok || json.Unmarshal(entry.Message[start:end], &content) != nil || len(content) <= 10*1024 {
		return entry, nil
	}
	data := []byte(content)
	digest := sha256.Sum256(data)
	name := hex.EncodeToString(digest[:]) + ".txt"
	mkdirErr := w.root.Mkdir(toolResultDir, 0700)
	if mkdirErr != nil && !errors.Is(mkdirErr, os.ErrExist) {
		return entry, mkdirErr
	}
	info, err := w.root.Lstat(toolResultDir)
	if err != nil || !info.IsDir() {
		return entry, errors.Join(err, ErrPathOutsideRoot)
	}
	path := toolResultDir + "/" + name
	if !w.writtenToolAssets[name] {
		if err := w.writeAsset(path, data); err != nil {
			return entry, err
		}
		if w.writtenToolAssets == nil {
			w.writtenToolAssets = make(map[string]bool)
		}
		w.writtenToolAssets[name] = true
	}
	if mkdirErr == nil && !w.deferSync {
		if err := syncRootDir(w.root); err != nil {
			return entry, err
		}
	}
	reference, _ := json.Marshal(fileRefPrefix + name)
	entry.Message = bytes.Join([][]byte{entry.Message[:start], reference, entry.Message[end:]}, nil)
	return entry, nil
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

// AppendImages stores image and large text assets. Returned entries retain
// literal text for the runner's same-step model context.
func (w *Writer) AppendImages(ctx context.Context, entry Entry) (Entry, error) {
	entries, err := w.AppendImagesBatch(ctx, []Entry{entry})
	if err != nil {
		return Entry{}, err
	}
	return entries[0], nil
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
	return w.appendBatchLocked(ctx, normalized, true)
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

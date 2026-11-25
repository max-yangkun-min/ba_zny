package sessions

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/transform"
)

func toolResultReference(kind string, message json.RawMessage) (name string, start, end int, ok bool) {
	if !externalizedKind(kind) {
		return "", 0, 0, false
	}
	start, end, ok = objectFieldRange(message, "content")
	if !ok || end-start < len(fileRefPrefix)+2 {
		return "", 0, 0, false
	}
	raw := message[start:end]
	if !bytes.HasPrefix(raw, []byte("\""+fileRefPrefix)) && !bytes.ContainsRune(raw[:len(fileRefPrefix)+1], '\\') {
		return "", 0, 0, false
	}
	var content string
	if json.Unmarshal(raw, &content) != nil {
		return "", 0, 0, false
	}
	name, ok = strings.CutPrefix(content, fileRefPrefix)
	return name, start, end, ok
}

func validToolResultName(name string) bool {
	// Older Python journals used the entry ID instead of a digest.
	return filepath.IsLocal(name) && !strings.HasPrefix(name, ".") && !strings.ContainsAny(name, "/\\:\x00") && !strings.HasSuffix(name, ".lock")
}

func toolResultDigest(name string) string {
	if digest, ok := strings.CutSuffix(name, ".txt"); ok && frozenDigest.MatchString(digest) {
		return digest
	}
	return ""
}

func validateToolResultFile(open historyOpenFunc, name string) error {
	if !validToolResultName(name) {
		return ErrPathOutsideRoot
	}
	f, err := open(toolResultDir + "/" + name)
	if err != nil {
		return err
	}
	defer f.Close()
	return copyToolResult(io.Discard, f, toolResultDigest(name))
}

func readToolResult(open historyOpenFunc, name string, read func(*os.File) ([]byte, error)) (string, error) {
	f, err := open(toolResultDir + "/" + name)
	if err != nil {
		return "", err
	}
	data, readErr := read(f)
	if err := errors.Join(readErr, f.Close()); err != nil {
		return "", err
	}
	if !utf8.Valid(data) {
		return "", errors.New("tool result is not valid UTF-8")
	}
	text := string(data)
	if toolResultDigest(name) == "" {
		// Match Python's universal newlines for legacy results.
		text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	}
	return text, nil
}

// ResolveToolResult restores the final assistant text without reading unrelated
// tool results from the writer's raw cache.
func (w *Writer) ResolveToolResult(content string) (string, error) {
	name, ok := strings.CutPrefix(content, fileRefPrefix)
	if !ok || toolResultDigest(name) == "" {
		return content, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return "", os.ErrClosed
	}
	text, err := readToolResult(w.root.Open, name, readAll)
	if errors.Is(err, os.ErrNotExist) {
		return content, nil
	}
	return text, err
}

func copyToolResult(dst io.Writer, data io.Reader, digest string) error {
	var checksum func() string
	if digest != "" {
		hash := sha256.New()
		dst = io.MultiWriter(dst, hash)
		checksum = func() string { return hex.EncodeToString(hash.Sum(nil)) }
	}
	if _, err := io.Copy(dst, transform.NewReader(data, encoding.UTF8Validator)); err != nil {
		return err
	}
	if checksum != nil && checksum() != digest {
		return errors.New("tool result content does not match its digest")
	}
	return nil
}

package daemon

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"syscall"
	"time"
)

const maxFileChunkBytes = 256 << 10

type fileChunkParams struct {
	readFileParams
	Offset     *int64 `json:"offset"`
	Length     int    `json:"length"`
	TotalSize  *int64 `json:"total_size"`
	ModifiedNS string `json:"modified_ns"`
}

type fileChunkResult struct {
	Offset     int64  `json:"offset"`
	TotalSize  int64  `json:"total_size"`
	ModifiedNS string `json:"modified_ns"`
	Content    string `json:"content_base64"`
	SHA256     string `json:"sha256,omitempty"`
}

// Each request owns just one file descriptor and one bounded chunk. The first
// request hashes a fixed-size view of the source; the receiver verifies the
// complete copy before converting it, including same-size source replacements.
// No remote file handles, transfer tickets, or background tasks survive a call.
func (s *Server) readFileChunkRequest(raw json.RawMessage) response {
	var p fileChunkParams
	if json.Unmarshal(raw, &p) != nil || p.Offset == nil || *p.Offset < 0 ||
		p.Length < 1 || p.Length > maxFileChunkBytes ||
		(*p.Offset > 0 && (p.TotalSize == nil || p.ModifiedNS == "")) {
		return response{OK: false, Code: "bad_params", Error: "read_file_chunk requires a valid offset and length (1..262144)"}
	}
	path, err := s.resolveFilePath(p.Path, p.Root, true, p.AgentAccess)
	if err != nil {
		return errorResponse(err)
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return errorResponse(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return errorResponse(err)
	}
	if !info.Mode().IsRegular() {
		return errorResponse(fmt.Errorf("chunk reads require a regular file"))
	}
	modified := strconv.FormatInt(info.ModTime().UnixNano(), 10)
	if p.TotalSize != nil && (*p.TotalSize != info.Size() || p.ModifiedNS != modified) {
		return errorResponse(fmt.Errorf("file changed during read"))
	}
	if *p.Offset > info.Size() {
		return errorResponse(fmt.Errorf("file offset exceeds source size"))
	}
	result := fileChunkResult{Offset: *p.Offset, TotalSize: info.Size(), ModifiedNS: modified}
	if *p.Offset == 0 {
		checksum, err := hashFileSource(io.NewSectionReader(file, 0, info.Size()), info.Size(), time.Now)
		if err != nil {
			return errorResponse(err)
		}
		result.SHA256 = checksum
	}
	data := make([]byte, min(int64(p.Length), info.Size()-*p.Offset))
	if _, err := file.ReadAt(data, *p.Offset); err != nil {
		return errorResponse(err)
	}
	after, err := file.Stat()
	if err != nil {
		return errorResponse(err)
	}
	if after.Size() != info.Size() || !after.ModTime().Equal(info.ModTime()) {
		return errorResponse(fmt.Errorf("file changed during read"))
	}
	result.Content = base64.StdEncoding.EncodeToString(data)
	return response{OK: true, Result: result}
}

// A caller cancelling its RPC does not cancel dispatch on the remote daemon.
// Bound that initial scan locally as well, without a new cancellation protocol.
// A blocking OS read itself cannot be interrupted by this elapsed-time check.
func hashFileSource(source io.Reader, size int64, now func() time.Time) (string, error) {
	deadline := now().Add(120 * time.Second)
	digest := sha256.New()
	buffer := make([]byte, 32<<10)
	for remaining := size; remaining > 0; {
		if !now().Before(deadline) {
			return "", fmt.Errorf("file checksum read timed out")
		}
		n, err := io.ReadFull(source, buffer[:min(int64(len(buffer)), remaining)])
		if err != nil {
			return "", fmt.Errorf("file changed during read: %w", err)
		}
		_, _ = digest.Write(buffer[:n])
		remaining -= int64(n)
	}
	if !now().Before(deadline) {
		return "", fmt.Errorf("file checksum read timed out")
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"hash"
	"io"
	"os"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// These bound abandoned uploads, not file size. A desktop connection is shared
// by many sessions, so its upload allowance must permit concurrent tool calls.
const (
	fileWriteIdleTimeout = 5 * time.Minute
	maxOwnerFileWrites   = 64
	maxPendingFileWrites = 256
)

// Only the transport creates owners. closed and all upload fields use fileWriteMu.
type fileWriteOwner struct{ closed bool }

type beginFileWriteParams struct {
	runtimeScope
	daemonrpc.BeginFileWriteParams
	Exclusive     bool    `json:"exclusive,omitempty"`
	Mode          *uint32 `json:"mode,omitempty"`
	ContentBase64 string  `json:"content_base64"`
}

type fileWriteChunkParams struct {
	runtimeScope
	daemonrpc.FileWriteChunkParams
}

type pendingFileWrite struct {
	owner   *fileWriteOwner
	params  beginFileWriteParams
	file    *os.File
	digest  hash.Hash
	offset  int64
	expires time.Time
	timer   *time.Timer
}

func (s *Server) fileWriteTime() time.Time {
	if s.fileWriteNow != nil {
		return s.fileWriteNow()
	}
	return time.Now()
}

func (s *Server) fileWriteRequest(req request) response {
	if req.writeOwner == nil {
		return errorResponse(runtimeFailure("bad_params", "file writes require a transport owner"))
	}
	if req.Method == daemonrpc.MethodBeginFileWrite {
		return s.beginFileWrite(req)
	}
	var p fileWriteChunkParams
	if json.Unmarshal(req.Params, &p) != nil || p.WriteID == "" {
		return errorResponse(runtimeFailure("bad_params", "write_id is required"))
	}
	s.fileWriteMu.Lock()
	w := s.fileWrites[p.WriteID]
	if w != nil && w.owner != req.writeOwner {
		s.fileWriteMu.Unlock()
		return errorResponse(runtimeFailure("file_write_owner", "write belongs to another connection"))
	}
	if w != nil && w.params.runtimeScope != p.runtimeScope {
		s.fileWriteMu.Unlock()
		return errorResponse(runtimeFailure("runtime_scope_mismatch", "write belongs to another runtime scope"))
	}
	if w != nil && !s.fileWriteTime().Before(w.expires) {
		s.discardFileWriteLocked(p.WriteID, w)
		w = nil
	}
	if req.Method == daemonrpc.MethodAbortFileWrite {
		if w != nil {
			s.discardFileWriteLocked(p.WriteID, w)
		}
		s.fileWriteMu.Unlock()
		return response{OK: true, Result: daemonrpc.AbortFileWriteResult{Aborted: true}}
	}
	if w == nil {
		s.fileWriteMu.Unlock()
		return errorResponse(runtimeFailure("file_write_missing", "write is absent or expired"))
	}
	if req.Method == daemonrpc.MethodWriteFileChunk {
		defer s.fileWriteMu.Unlock()
		if p.Offset == nil || *p.Offset != w.offset || len(p.ContentBase64) > base64.StdEncoding.EncodedLen(maxFileChunkBytes) {
			return errorResponse(runtimeFailure("bad_params", "chunk requires the exact next offset and at most 262144 bytes"))
		}
		data, err := base64.StdEncoding.DecodeString(p.ContentBase64)
		if err != nil || len(data) == 0 || len(data) > maxFileChunkBytes || int64(len(data)) > *w.params.Size-w.offset {
			return errorResponse(runtimeFailure("bad_params", "invalid chunk content or size"))
		}
		n, err := w.file.Write(data)
		if err == nil && n != len(data) {
			err = io.ErrShortWrite
		}
		if err != nil {
			s.discardFileWriteLocked(p.WriteID, w)
			return errorResponse(err)
		}
		_, _ = w.digest.Write(data)
		w.offset += int64(n)
		w.expires = s.fileWriteTime().Add(fileWriteIdleTimeout)
		w.timer.Reset(fileWriteIdleTimeout)
		offset := w.offset
		return response{OK: true, Result: daemonrpc.WriteChunkResult{NextOffset: &offset}}
	}
	// Taking the upload is the commit boundary. Disconnect/abort can no longer
	// close its source; shutdown waits for this one local write to finish.
	delete(s.fileWrites, p.WriteID)
	w.timer.Stop()
	if s.fileWriteActive == 0 {
		s.fileWriteIdle = make(chan struct{})
	}
	s.fileWriteActive++
	s.fileWriteMu.Unlock()
	defer func() {
		w.file.Close()
		os.Remove(w.file.Name())
		s.fileWriteMu.Lock()
		s.fileWriteActive--
		if s.fileWriteActive == 0 {
			close(s.fileWriteIdle)
		}
		s.fileWriteMu.Unlock()
	}()
	if w.offset != *w.params.Size || hex.EncodeToString(w.digest.Sum(nil)) != w.params.SHA256 {
		return errorResponse(runtimeFailure("bad_params", "write size or checksum does not match"))
	}
	// Re-admit the frozen destination and runtime generation, never the later
	// caller's params. Re-resolve confinement and symlinks immediately before IO.
	raw, _ := json.Marshal(w.params)
	release, err := s.admitRuntimeRequest(request{Method: daemonrpc.MethodBeginFileWrite, Params: raw})
	if err != nil {
		return errorResponse(err)
	}
	defer release()
	written, err := s.writeFileFromReader(writeFileParams{Path: w.params.Path, Root: w.params.Root, AgentAccess: w.params.AgentAccess, Tags: w.params.Tags, Exclusive: w.params.Exclusive, Mode: w.params.Mode}, io.NewSectionReader(w.file, 0, *w.params.Size), *w.params.Size)
	if err != nil {
		return errorResponse(err)
	}
	return response{OK: true, Result: daemonrpc.CommitFileWriteResult{Written: written}}
}

func (s *Server) beginFileWrite(req request) response {
	var p beginFileWriteParams
	if json.Unmarshal(req.Params, &p) != nil || p.Size == nil || *p.Size < 0 {
		return errorResponse(runtimeFailure("bad_params", "nonnegative size is required"))
	}
	digest, err := hex.DecodeString(p.SHA256)
	if err != nil || len(digest) != sha256.Size || hex.EncodeToString(digest) != p.SHA256 {
		return errorResponse(runtimeFailure("bad_params", "sha256 must be 64 lowercase hexadecimal characters"))
	}
	// Content is sent only in bounded chunks; do not retain unrelated wire data.
	p.ContentBase64 = ""
	release, err := s.admitRuntimeRequest(req)
	if err != nil {
		return errorResponse(err)
	}
	defer release()
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	if s.fileWriteStopped || req.writeOwner.closed {
		return errorResponse(runtimeFailure("file_write_closed", "file write owner is closed"))
	}
	owned := 0
	for _, w := range s.fileWrites {
		if w.owner == req.writeOwner {
			owned++
		}
	}
	if owned >= maxOwnerFileWrites || len(s.fileWrites) >= maxPendingFileWrites {
		return errorResponse(runtimeFailure("file_write_limit", "too many active file writes"))
	}
	var nonce [16]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return errorResponse(err)
	}
	if s.fileWriteDir == "" {
		s.fileWriteDir, err = os.MkdirTemp("", "blade-file-writes-")
		if err != nil {
			return errorResponse(err)
		}
	}
	file, err := os.CreateTemp(s.fileWriteDir, "upload-") // private 0600 spool
	if err != nil {
		return errorResponse(err)
	}
	if s.fileWrites == nil {
		s.fileWrites = make(map[string]*pendingFileWrite)
	}
	id := hex.EncodeToString(nonce[:])
	w := &pendingFileWrite{owner: req.writeOwner, params: p, file: file, digest: sha256.New(), expires: s.fileWriteTime().Add(fileWriteIdleTimeout)}
	s.fileWrites[id] = w
	w.timer = time.AfterFunc(fileWriteIdleTimeout, func() { s.expireFileWrite(id) })
	return response{OK: true, Result: daemonrpc.BeginFileWriteResult{WriteID: id}}
}

func (s *Server) expireFileWrite(id string) {
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	if w := s.fileWrites[id]; w != nil {
		if remaining := w.expires.Sub(s.fileWriteTime()); remaining > 0 {
			w.timer.Reset(remaining) // an old callback may race a successful chunk
		} else {
			s.discardFileWriteLocked(id, w)
		}
	}
}

func (s *Server) discardFileWriteLocked(id string, w *pendingFileWrite) {
	delete(s.fileWrites, id)
	w.timer.Stop()
	w.file.Close()
	os.Remove(w.file.Name())
}

func (s *Server) closeFileWriteOwner(owner *fileWriteOwner) {
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	owner.closed = true
	for id, w := range s.fileWrites {
		if w.owner == owner {
			s.discardFileWriteLocked(id, w)
		}
	}
}

func (s *Server) abortRuntimeFileWrites(sessionID string) {
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	for id, w := range s.fileWrites {
		if w.params.RuntimeSessionID == sessionID {
			s.discardFileWriteLocked(id, w)
		}
	}
}

func (s *Server) stopPendingFileWrites() {
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	s.fileWriteStopped = true
	for id, w := range s.fileWrites {
		s.discardFileWriteLocked(id, w)
	}
}

func (s *Server) shutdownFileWrites(ctx context.Context) error {
	s.stopPendingFileWrites()
	s.fileWriteMu.Lock()
	idle := s.fileWriteIdle
	s.fileWriteMu.Unlock()
	if idle != nil {
		select {
		case <-idle:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	s.fileWriteMu.Lock()
	defer s.fileWriteMu.Unlock()
	// Only our private directory is removed. Crash leftovers rely on OS temp
	// cleanup; there is no cross-process sweep, persistent upload or replay log.
	err := os.RemoveAll(s.fileWriteDir)
	s.fileWriteDir = ""
	return err
}

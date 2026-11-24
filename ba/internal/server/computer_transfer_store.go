package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	transferChunk = 8 << 20
	transferMax   = 2 << 30
	transferIdle  = 30 * time.Minute
)

type transferResponse struct {
	ID         string  `json:"id"`
	Direction  string  `json:"direction"`
	RemotePath string  `json:"remote_path"`
	Size       int64   `json:"size"`
	Received   int64   `json:"received"`
	State      string  `json:"state"`
	Error      *string `json:"error"`
	ChunkSize  int     `json:"chunk_size"`
}

type computerTransfer struct {
	mu                    sync.Mutex // Protects progress, state and spool I/O, including unlink.
	response              transferResponse
	session, user, daemon string
	token, path, checksum string
	touched               time.Time
	deleted               bool
}

func (t *computerTransfer) mark(state, detail string) {
	t.response.State = state
	if detail != "" {
		t.response.Error = &detail
	}
	t.touched = time.Now()
}

func (t *computerTransfer) verify() (bool, error) {
	if t.checksum == "" {
		return true, nil
	}
	f, err := os.Open(t.path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	digest := sha256.New()
	n, err := io.Copy(digest, f)
	return n == t.response.Size && hex.EncodeToString(digest.Sum(nil)) == t.checksum, err
}

type computerTransferStore struct {
	root     string
	lifetime context.Context
	initMu   sync.Mutex
	ready    bool
	mu       sync.Mutex
	entries  map[string]*computerTransfer
}

func (s *computerTransferStore) open(ctx context.Context) error {
	if err := os.MkdirAll(s.root, 0700); err != nil {
		return err
	}
	dir, err := os.Open(s.root)
	if err != nil {
		return err
	}
	defer dir.Close()
	for ctx.Err() == nil {
		entries, err := dir.ReadDir(128)
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), "tr_") && !entry.IsDir() {
				if err := os.Remove(filepath.Join(s.root, entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

func (s *computerTransferStore) maintain(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.sweep(ctx, time.Now())
		}
	}
}

func (s *computerTransferStore) prepare(ctx context.Context) error {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.ready {
		return ctx.Err()
	}
	if err := s.open(ctx); err != nil {
		return err
	}
	s.ready = true
	if s.lifetime != nil {
		go s.maintain(s.lifetime)
	}
	return nil
}

func (s *computerTransferStore) create(ctx context.Context, session, user, daemon, direction, remotePath string, size int64, checksum string) (*computerTransfer, error) {
	if err := s.prepare(ctx); err != nil {
		return nil, err
	}
	id := "tr_" + hex.EncodeToString(randomTransferBytes(12))
	f, err := os.CreateTemp(s.root, id+"-")
	if err != nil {
		return nil, err
	}
	if err := f.Close(); err != nil {
		os.Remove(f.Name())
		return nil, err
	}
	t := &computerTransfer{
		response: transferResponse{ID: id, Direction: direction, RemotePath: remotePath, Size: size, State: "uploading", ChunkSize: transferChunk},
		session:  session, user: user, daemon: daemon, path: f.Name(), checksum: checksum,
		token: base64.RawURLEncoding.EncodeToString(randomTransferBytes(32)), touched: time.Now(),
	}
	s.mu.Lock()
	s.entries[id] = t
	s.mu.Unlock()
	return t, nil
}

func randomTransferBytes(n int) []byte {
	buf := make([]byte, n)
	rand.Read(buf)
	return buf
}

func (s *computerTransferStore) get(id string) *computerTransfer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.entries[id]
}

// Caller holds t.mu. Retain the entry if unlink failed so cleanup can retry.
func (s *computerTransferStore) remove(t *computerTransfer) error {
	if err := os.Remove(t.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	t.deleted = true
	s.mu.Lock()
	delete(s.entries, t.response.ID)
	s.mu.Unlock()
	return nil
}

func (s *computerTransferStore) sweep(ctx context.Context, now time.Time) {
	s.mu.Lock()
	entries := make([]*computerTransfer, 0, len(s.entries))
	for _, t := range s.entries {
		entries = append(entries, t)
	}
	s.mu.Unlock()
	for _, t := range entries {
		if ctx.Err() != nil {
			return
		}
		if !t.mu.TryLock() {
			continue
		}
		if !t.deleted && now.Sub(t.touched) > transferIdle {
			if err := s.remove(t); err != nil {
				slog.Warn("transfer cleanup failed", "error", err)
			}
		}
		t.mu.Unlock()
	}
}

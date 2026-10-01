package daemon

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type chunkReply struct {
	Offset     int64  `json:"offset"`
	TotalSize  int64  `json:"total_size"`
	ModifiedNS string `json:"modified_ns"`
	SHA256     string `json:"sha256"`
	Content    string `json:"content_base64"`
}

type countedHashSource struct {
	io.Reader
	reads int
}

func (r *countedHashSource) Read(p []byte) (int, error) {
	r.reads++
	return r.Reader.Read(p)
}

func TestFileChunkChecksumStopsAtLocalDeadline(t *testing.T) {
	start := time.Unix(1, 0)
	checks := 0
	source := &countedHashSource{Reader: bytes.NewReader(make([]byte, 96<<10))}
	_, err := hashFileSource(source, 96<<10, func() time.Time {
		checks++
		if checks <= 2 {
			return start
		}
		return start.Add(120 * time.Second)
	})
	if err == nil || !strings.Contains(err.Error(), "timed out") || source.reads != 1 {
		t.Fatalf("remote scan continued after its own deadline: reads=%d err=%v", source.reads, err)
	}
	if _, err := hashFileSource(bytes.NewReader([]byte("short")), 20, func() time.Time { return start }); err == nil {
		t.Fatal("source shrinking during first checksum was accepted")
	}
}

func chunkRequest(t *testing.T, s *Server, p map[string]any) (chunkReply, response) {
	t.Helper()
	raw, _ := json.Marshal(p)
	resp := s.dispatch(request{Method: "read_file_chunk", Params: raw})
	var result chunkReply
	if resp.OK {
		raw, err := json.Marshal(resp.Result)
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
	}
	return result, resp
}
func TestFileChunkLargeSourceAndMutation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "大扫描 report.pdf")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	block := bytes.Repeat([]byte("large PDF bytes\x00"), 16384)
	h := sha256.New()
	for i := 0; i < 100; i++ {
		if _, err := io.MultiWriter(f, h).Write(block); err != nil {
			t.Fatal(err)
		}
	}
	f.Close()
	s := &Server{workspace: dir, home: dir}
	p := map[string]any{"path": path, "agent_access": true, "offset": 0, "length": 256 << 10}
	first, resp := chunkRequest(t, s, p)
	if !resp.OK {
		t.Fatalf("chunk read failed: %+v", resp)
	}
	if first.SHA256 != hex.EncodeToString(h.Sum(nil)) || first.TotalSize <= 20<<20 || first.ModifiedNS == "" {
		t.Fatalf("source identity: %+v", first)
	}
	got := sha256.New()
	var offset int64
	for {
		result := first
		if offset > 0 {
			p["offset"] = offset
			p["total_size"] = first.TotalSize
			p["modified_ns"] = first.ModifiedNS
			result, resp = chunkRequest(t, s, p)
			if !resp.OK {
				t.Fatalf("chunk %d: %+v", offset, resp)
			}
		}
		data, err := base64.StdEncoding.DecodeString(result.Content)
		if err != nil {
			t.Fatal(err)
		}
		if result.Offset != offset || result.TotalSize != first.TotalSize || len(data) > 256<<10 {
			t.Fatal("invalid chunk")
		}
		got.Write(data)
		offset += int64(len(data))
		if offset == first.TotalSize {
			break
		}
		if len(data) == 0 {
			t.Fatal("premature EOF")
		}
	}
	if !bytes.Equal(got.Sum(nil), h.Sum(nil)) {
		t.Fatal("source bytes changed")
	}
	f, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.Write([]byte("changed"))
	f.Close()
	p["offset"] = int64(256 << 10)
	if _, r := chunkRequest(t, s, p); r.OK || !strings.Contains(r.Error, "changed") {
		t.Fatalf("source mutation accepted: %+v", r)
	}
}
func TestFileChunkRejectsInvalidRangesAndKeepsPathBoundary(t *testing.T) {
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.pdf")
	os.WriteFile(outside, []byte("pdf"), 0600)
	s := &Server{workspace: dir, home: dir}
	for _, p := range []map[string]any{
		{"path": outside, "agent_access": true, "offset": -1, "length": 1},
		{"path": outside, "agent_access": true, "offset": 0, "length": 0},
		{"path": outside, "agent_access": true, "offset": 0, "length": (256 << 10) + 1},
		{"path": outside, "agent_access": true, "offset": 4, "length": 1},
		{"path": outside, "agent_access": false, "root": dir, "offset": 0, "length": 1},
		{"path": dir, "agent_access": true, "offset": 0, "length": 1},
	} {
		if _, r := chunkRequest(t, s, p); r.OK {
			t.Fatalf("accepted invalid input: %+v", p)
		}
	}
	if _, r := chunkRequest(t, s, map[string]any{"path": outside, "agent_access": true, "offset": 0, "length": 1}); !r.OK {
		t.Fatalf("explicit Read cannot read runtime path: %+v", r)
	}
}

func TestFileChunkTCPFrameAndRuntimeFence(t *testing.T) {
	s, conn, reader := tcpPair(t)
	path := filepath.Join(s.workspace, "large.pdf")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Truncate(27 << 20); err != nil {
		t.Fatal(err)
	}
	file.Close()
	p := map[string]any{"path": path, "agent_access": true, "offset": 0, "length": 256 << 10}
	sendTCP(t, conn, "chunk", "sandbox-secret", "read_file_chunk", p)
	frame := readTCP(t, conn, reader)
	if frame.OK == nil || !*frame.OK {
		t.Fatalf("chunk failed: %+v", frame)
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) > 350<<10 {
		t.Fatalf("oversized frame: %d", len(raw))
	}
	t.Logf("27 MiB source: encoded frame=%d bytes", len(raw))
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 1, "open"))
	p["runtime_session_id"], p["runtime_generation"] = "session-1", 1
	if _, r := chunkRequest(t, s, p); !r.OK {
		t.Fatalf("valid runtime failed: %+v", r)
	}
	requireRuntimeOK(t, runtimeControl(t, s, "session-1", 2, "close"))
	if _, r := chunkRequest(t, s, p); r.OK {
		t.Fatal("stale runtime could read PDF chunk")
	}
}

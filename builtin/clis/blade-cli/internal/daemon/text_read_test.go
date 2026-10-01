package daemon

import (
	"bufio"
	"bytes"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/iotest"
)

func TestTextReadSharedPythonContract(t *testing.T) {
	raw, err := os.ReadFile("../../../../../ba/internal/runner/tools/testdata/text_read_contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name          string
		Source        string `json:"source_base64"`
		Offset, Limit int
		Repeat        int
		Page          textReadResult
	}
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			source, err := base64.StdEncoding.DecodeString(c.Source)
			if err != nil {
				t.Fatal(err)
			}
			if c.Repeat > 0 {
				source = bytes.Repeat(source, c.Repeat)
			}
			got, err := readTextPage(iotest.OneByteReader(bytes.NewReader(source)), c.Offset-1, c.Limit)
			if err != nil || !reflect.DeepEqual(got, c.Page) {
				t.Fatalf("page=%+v want=%+v err=%v", got, c.Page, err)
			}
		})
	}
}

func writeLargeTextFixture(t testing.TB, path string, singleLine bool) (int64, string) {
	t.Helper()
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	digest := md5.New()
	writer := bufio.NewWriter(io.MultiWriter(file, digest))
	line := strings.Repeat("x", 511) + "\n"
	if singleLine {
		line = strings.Repeat("x", 512)
	}
	const count = 45000
	for i := 0; i < count; i++ {
		if _, err = writer.WriteString(line); err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Flush(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	return count * 512, hex.EncodeToString(digest.Sum(nil))
}

func TestTextReadLargeFileBoundedRPC(t *testing.T) {
	s, conn, reader := tcpPair(t)
	path := filepath.Join(s.workspace, "large.csv")
	size, wantSum := writeLargeTextFixture(t, path, false)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	sendTCP(t, conn, "page", "sandbox-secret", "read_text", map[string]any{"path": path, "agent_access": true, "offset": 40000, "limit": 2})
	frame := readTCP(t, conn, reader)
	runtime.ReadMemStats(&after)
	payload, err := json.Marshal(frame.Result)
	if err != nil {
		t.Fatal(err)
	}
	var page textReadResult
	if err = json.Unmarshal(payload, &page); err != nil {
		t.Fatal(err)
	}
	if frame.OK == nil || !*frame.OK || page.TotalLines != 45000 || page.Checksum != wantSum || !strings.HasPrefix(page.Content, " 40001\t") {
		t.Fatalf("frame=%+v page=%+v", frame, page)
	}
	if len(payload) > 2048 || after.TotalAlloc-before.TotalAlloc > 2<<20 {
		t.Fatalf("unbounded RPC: payload=%d allocated=%d", len(payload), after.TotalAlloc-before.TotalAlloc)
	}
	t.Logf("file_bytes=%d rpc_result_bytes=%d allocated_bytes=%d checksum=%s", size, len(payload), after.TotalAlloc-before.TotalAlloc, page.Checksum)
	sendTCP(t, conn, "guidance", "sandbox-secret", "read_text", map[string]any{"path": path, "agent_access": true, "offset": 0, "limit": 45000})
	frame = readTCP(t, conn, reader)
	payload, err = json.Marshal(frame.Result)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(payload, &page); err != nil {
		t.Fatal(err)
	}
	if frame.OK == nil || !*frame.OK || len(payload) > 2048 || len(page.Content) != 1200 || page.ContentChars < 20000 || page.Checksum != wantSum {
		t.Fatalf("unbounded guidance page: %+v bytes=%d", page, len(payload))
	}

}

func TestTextReadHugeSingleLineAndInvalidRequest(t *testing.T) {
	path := filepath.Join(t.TempDir(), "large.json")
	_, wantSum := writeLargeTextFixture(t, path, true)
	s := &Server{}
	params, _ := json.Marshal(map[string]any{"path": path, "agent_access": true, "offset": 0, "limit": 1})
	response := s.dispatch(request{Method: "read_text", Params: params})
	if !response.OK {
		t.Fatal(response.Error)
	}
	page := response.Result.(textReadResult)
	if page.TotalLines != 1 || page.Checksum != wantSum || page.ContentChars != 2022 || !strings.HasSuffix(page.Content, "... (truncated)") {
		t.Fatalf("page=%+v", page)
	}
	for _, params := range []string{`{"offset":-1,"limit":1}`, `{"limit":0}`, `{"limit":-1}`} {
		if result := s.readTextRequest(json.RawMessage(params)); result.OK || result.Code != "bad_params" {
			t.Fatalf("accepted %s: %+v", params, result)
		}
	}
	dir, _ := json.Marshal(map[string]any{"path": filepath.Dir(path), "agent_access": true, "limit": 1})
	if result := s.readTextRequest(dir); result.OK {
		t.Fatal("directory accepted")
	}
}

func BenchmarkTextReadLargePage(b *testing.B) {
	path := filepath.Join(b.TempDir(), "large.csv")
	size, _ := writeLargeTextFixture(b, path, false)
	b.ReportAllocs()
	b.SetBytes(size)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f, err := os.Open(path)
		if err != nil {
			b.Fatal(err)
		}
		_, err = readTextPage(f, 40000, 2)
		_ = f.Close()
		if err != nil {
			b.Fatal(err)
		}
	}
}

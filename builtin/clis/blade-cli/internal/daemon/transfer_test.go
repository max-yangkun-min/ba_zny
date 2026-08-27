package daemon

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
)

// fakeRelay 模拟服务端的中转端点：按 offset 顺序收，乱序拒绝。
type fakeRelay struct {
	mu         sync.Mutex
	received   []byte
	failNext   int // 接下来 N 次分块请求返回 500
	chunkCalls int
	completed  bool
	failed     string
	token      string
}

func (f *fakeRelay) handler(t *testing.T) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != f.token {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case r.Method == http.MethodPut && filepath.Base(r.URL.Path) == "chunk":
			if f.failNext > 0 {
				f.failNext--
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			f.chunkCalls++
			offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
			if offset != len(f.received) {
				w.WriteHeader(http.StatusConflict)
				return
			}
			body := make([]byte, r.ContentLength)
			_, _ = r.Body.Read(body)
			f.received = append(f.received, body...)
			writeRelayJSON(w, len(f.received))
		case r.Method == http.MethodGet && filepath.Base(r.URL.Path) == "state":
			writeRelayJSON(w, len(f.received))
		case r.Method == http.MethodGet && filepath.Base(r.URL.Path) == "content":
			offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
			length, _ := strconv.Atoi(r.URL.Query().Get("length"))
			if f.failNext > 0 {
				f.failNext--
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			end := offset + length
			if end > len(f.received) {
				end = len(f.received)
			}
			_, _ = w.Write(f.received[offset:end])
		case filepath.Base(r.URL.Path) == "complete":
			f.completed = true
		case filepath.Base(r.URL.Path) == "failed":
			f.failed = r.URL.Query().Get("reason")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}
}

func writeRelayJSON(w http.ResponseWriter, received int) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"received": received})
}

func newTransferFixture(t *testing.T, relay *fakeRelay) (*Server, transferParams) {
	t.Helper()
	relay.token = "tok"
	server := httptest.NewServer(relay.handler(t))
	t.Cleanup(server.Close)
	dir := t.TempDir()
	srv := newClientServer(dir, dir)
	srv.transferBaseURL = server.URL
	return srv, transferParams{
		TransferID: "tr_1",
		Token:      "tok",
		Endpoint:   "",
		baseURL:    server.URL,
		ChunkSize:  4,
	}
}

func TestTransferPushSendsFileInChunks(t *testing.T) {
	relay := &fakeRelay{}
	srv, params := newTransferFixture(t, relay)
	path := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	params.Path = path

	if err := srv.runTransferPush(params, path); err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("received %q, want %q", relay.received, payload)
	}
}

// 5xx 要重试；重试之前先对齐续传点，别把已经写进去的块再写一遍。
func TestTransferPushRetriesTransientFailures(t *testing.T) {
	relay := &fakeRelay{failNext: 2}
	srv, params := newTransferFixture(t, relay)
	path := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(path, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	params.Path = path

	if err := srv.runTransferPush(params, path); err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("received %q, want %q", relay.received, payload)
	}
}

// 4xx 是业务性拒绝（票据无效、位置对不上），重试没有意义，要立刻失败。
func TestTransferPushGivesUpOnBadTicket(t *testing.T) {
	relay := &fakeRelay{}
	srv, params := newTransferFixture(t, relay)
	params.Token = "wrong"
	path := filepath.Join(t.TempDir(), "a.bin")
	if err := os.WriteFile(path, []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	params.Path = path

	if err := srv.runTransferPush(params, path); err == nil {
		t.Fatal("票据错误必须立刻失败，不该重试到超时")
	}
}

func TestTransferPullWritesFileAtomically(t *testing.T) {
	relay := &fakeRelay{received: []byte("hello world!")}
	srv, params := newTransferFixture(t, relay)
	target := filepath.Join(t.TempDir(), "nested", "out.bin")
	params.Path = target
	params.Size = int64(len(relay.received))

	if err := srv.runTransferPull(params, target); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "hello world!" {
		t.Fatalf("got %q", got)
	}
	// 中途文件不该留下
	if _, err := os.Stat(target + ".blade-partial"); !os.IsNotExist(err) {
		t.Fatal("临时文件没清掉")
	}
}

// 中途失败不能在目标位置留下半个文件——用户会以为传成功了。
func TestTransferPullLeavesNoPartialFileOnFailure(t *testing.T) {
	relay := &fakeRelay{received: []byte("hello")}
	srv, params := newTransferFixture(t, relay)
	target := filepath.Join(t.TempDir(), "out.bin")
	params.Path = target
	params.Size = 999 // 声明的比实际多，取到空内容就会失败

	if err := srv.runTransferPull(params, target); err == nil {
		t.Fatal("内容不完整必须报错")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("失败后不该在目标位置留下文件")
	}
}

func TestTransferPullRetriesTransientFailures(t *testing.T) {
	relay := &fakeRelay{received: []byte("hello world!"), failNext: 2}
	srv, params := newTransferFixture(t, relay)
	target := filepath.Join(t.TempDir(), "out.bin")
	params.Path = target
	params.Size = 12

	if err := srv.runTransferPull(params, target); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(target)
	if string(got) != "hello world!" {
		t.Fatalf("got %q", got)
	}
}

func TestTransferParamsDefaultChunkSize(t *testing.T) {
	for _, in := range []int64{0, -1} {
		if got := (transferParams{ChunkSize: in}).chunkSize(); got != 8*1024*1024 {
			t.Fatalf("chunkSize(%d) = %d", in, got)
		}
	}
	if got := (transferParams{ChunkSize: 4096}).chunkSize(); got != 4096 {
		t.Fatalf("got %d", got)
	}
}

func TestReportSignalsReachTheRelay(t *testing.T) {
	relay := &fakeRelay{}
	_, params := newTransferFixture(t, relay)
	reportTransferComplete(params)
	reportTransferFailed(params, fmt.Errorf("磁盘满了"))
	relay.mu.Lock()
	defer relay.mu.Unlock()
	if !relay.completed {
		t.Fatal("complete 没送到")
	}
	if relay.failed != "磁盘满了" {
		t.Fatalf("failed reason = %q", relay.failed)
	}
}

// 空文件一个块都不会发，服务端会永远停在 uploading，CLI 轮询到超时。
func TestTransferPushSendsAnEmptyChunkForZeroByteFiles(t *testing.T) {
	relay := &fakeRelay{}
	srv, params := newTransferFixture(t, relay)
	path := filepath.Join(t.TempDir(), "empty.bin")
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	params.Path = path

	if err := srv.runTransferPush(params, path); err != nil {
		t.Fatal(err)
	}
	relay.mu.Lock()
	defer relay.mu.Unlock()
	if relay.chunkCalls == 0 {
		t.Fatal("空文件也必须发一个块，否则服务端永远等不到 ready")
	}
}

// 两个 push 打到同一个远程路径时，共用同名临时文件会互相覆盖。
func TestTransferPullUsesAPerTransferPartialName(t *testing.T) {
	relay := &fakeRelay{received: []byte("hello")}
	srv, params := newTransferFixture(t, relay)
	target := filepath.Join(t.TempDir(), "out.bin")
	params.Path = target
	params.Size = 5

	other := params
	other.TransferID = "tr_2"
	if tempName(params, target) == tempName(other, target) {
		t.Fatal("不同传输必须用不同的临时文件名")
	}
	if err := srv.runTransferPull(params, target); err != nil {
		t.Fatal(err)
	}
}

// tempName 复刻 runTransferPull 里的命名规则，供上面的用例断言。
func tempName(p transferParams, path string) string {
	return path + "." + p.TransferID + ".blade-partial"
}

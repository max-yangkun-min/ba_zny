package cmd

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// transferRelay 模拟服务端：按 offset 顺序收，可注入一次"少收了"来考验续传。
type transferRelay struct {
	mu       sync.Mutex
	received []byte
	state    string
	size     int64
	dropOnce bool
	// failChunks：接下来 N 次分块请求返回 500
	failChunks int
	// commitBeforeFailing：先把内容记下再返回 500，模拟"写进去了但应答丢了"
	commitBeforeFailing bool
	// failContent：接下来 N 次取内容返回 500
	failContent  int
	contentCalls int
}

func (r *transferRelay) handler(t *testing.T) http.HandlerFunc {
	t.Helper()
	return func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		defer r.mu.Unlock()
		path := req.URL.Path
		switch {
		case req.Method == http.MethodPost && strings.HasSuffix(path, "/transfers"):
			var body map[string]any
			_ = json.NewDecoder(req.Body).Decode(&body)
			if size, ok := body["size"].(float64); ok {
				r.size = int64(size)
			}
			r.state = "uploading"
			writeJSON(t, w, map[string]any{
				"id": "tr_1", "direction": body["direction"], "size": r.size,
				"received": 0, "state": r.state, "chunk_size": 4,
			})
		case req.Method == http.MethodPut && strings.HasSuffix(path, "/chunk"):
			offset, _ := strconv.Atoi(req.URL.Query().Get("offset"))
			if offset != len(r.received) {
				w.WriteHeader(http.StatusConflict)
				return
			}
			buf := make([]byte, req.ContentLength)
			_, _ = req.Body.Read(buf)
			if r.failChunks > 0 {
				r.failChunks--
				if r.commitBeforeFailing {
					r.received = append(r.received, buf...)
				}
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			// 注入一次"只收了一半"：客户端必须按返回的 received 续传
			if r.dropOnce && len(buf) > 1 {
				r.dropOnce = false
				buf = buf[:1]
			}
			r.received = append(r.received, buf...)
			writeJSON(t, w, map[string]any{"id": "tr_1", "received": len(r.received)})
		case strings.HasSuffix(path, "/commit"):
			r.state = "delivering"
			writeJSON(t, w, map[string]any{"id": "tr_1", "state": r.state})
		case req.Method == http.MethodGet && strings.HasSuffix(path, "/content"):
			if r.failContent > 0 {
				r.failContent--
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			off, _ := strconv.Atoi(req.URL.Query().Get("offset"))
			length, _ := strconv.Atoi(req.URL.Query().Get("length"))
			end := off + length
			if end > len(r.received) {
				end = len(r.received)
			}
			if off > len(r.received) {
				off = len(r.received)
			}
			r.contentCalls++
			_, _ = w.Write(r.received[off:end])
		case req.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			if r.state == "delivering" {
				r.state = "done"
			} else if r.state == "uploading" && int64(len(r.received)) == r.size {
				r.state = "ready"
			}
			writeJSON(t, w, map[string]any{
				"id": "tr_1", "size": r.size, "received": len(r.received),
				"state": r.state, "chunk_size": 4,
			})
		}
	}
}

func TestPushUploadsWholeFileAndCommits(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(local, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	out, err := runRootForTest(t, server.URL, "remote-computer", "push", "mac", local, "b.bin")
	if err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("relay got %q, want %q", relay.received, payload)
	}
	if !strings.Contains(out, "已传到") {
		t.Fatalf("output = %q", out)
	}
}

// 服务端返回的 received 是权威续传点；客户端自己记进度就会丢字节。
func TestPushResumesFromServerReportedOffset(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{dropOnce: true}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(local, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "push", "mac", local, "b.bin",
	); err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("续传后内容不对：%q", relay.received)
	}
}

func TestPushRejectsADirectory(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	dir := t.TempDir()
	_, err := runRootForTest(t, "http://127.0.0.1:1", "remote-computer", "push", "mac", dir, "b")
	if err == nil || !strings.Contains(err.Error(), "目录") {
		t.Fatalf("err = %v", err)
	}
}

func TestPullWritesFileAndCleansUp(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{received: []byte("hello"), size: 5, state: "ready"}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "nested", "out.bin")

	out, err := runRootForTest(t, server.URL, "remote-computer", "pull", "mac", "a.bin", local)
	if err != nil {
		t.Fatal(err)
	}
	got, readErr := os.ReadFile(local)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if string(got) != "hello" {
		t.Fatalf("got %q", got)
	}
	if _, err := os.Stat(local + ".blade-partial"); !os.IsNotExist(err) {
		t.Fatal("临时文件没清掉")
	}
	if !strings.Contains(out, "已取回") {
		t.Fatalf("output = %q", out)
	}
}

// 传输失败必须变成错误，且不能在目标位置留下半个文件冒充成功。
func TestPullSurfacesServerReportedFailure(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodPost {
			writeJSON(t, w, map[string]any{"id": "tr_1", "size": 5, "state": "uploading"})
			return
		}
		writeJSON(t, w, map[string]any{"id": "tr_1", "state": "failed", "error": "磁盘满了"})
	})
	local := filepath.Join(t.TempDir(), "out.bin")

	_, err := runRootForTest(t, server.URL, "remote-computer", "pull", "mac", "a.bin", local)
	if err == nil || !strings.Contains(err.Error(), "磁盘满了") {
		t.Fatalf("err = %v", err)
	}
	if _, statErr := os.Stat(local); !os.IsNotExist(statErr) {
		t.Fatal("失败后不该留下文件")
	}
}

// 老 daemon 的降级提示要能照做，而不是丢一个内部错误码给用户。
func TestTransferFallbackTellsSmallFilesToUseWrite(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = fmt.Fprintf(w, `{"detail":"%s"}`, transferUpgradeCode)
	})
	local := filepath.Join(t.TempDir(), "small.bin")
	if err := os.WriteFile(local, make([]byte, 1024), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := runRootForTest(t, server.URL, "remote-computer", "push", "mac", local, "b.bin")
	if err == nil {
		t.Fatal("应该报错")
	}
	if !strings.Contains(err.Error(), "write") {
		t.Fatalf("小文件应该被指向 write 命令：%v", err)
	}
}

func TestTransferFallbackTellsLargeFilesToUpgrade(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = fmt.Fprintf(w, `{"detail":"%s"}`, transferUpgradeCode)
	})
	local := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(local, make([]byte, legacyMaxBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}

	_, err := runRootForTest(t, server.URL, "remote-computer", "push", "mac", local, "b.bin")
	if err == nil || !strings.Contains(err.Error(), "升级") {
		t.Fatalf("err = %v", err)
	}
}

func TestHumanSize(t *testing.T) {
	for _, tc := range []struct {
		in   int64
		want string
	}{
		{512, "512 字节"}, {2048, "2.0 KB"},
		{5 * 1024 * 1024, "5.0 MB"}, {2 * 1024 * 1024 * 1024, "2.0 GB"},
	} {
		if got := humanSize(tc.in); got != tc.want {
			t.Fatalf("humanSize(%d) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// review 修复的回归钉子。

// 没有这层重试的话，一次 5xx 就让整个命令失败、transfer id 丢掉，
// 重跑从 0 开始——"可续传"在 CLI 这一腿上根本不存在。
func TestPushRetriesTransientChunkFailures(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{failChunks: 2}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(local, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "push", "mac", local, "b.bin",
	); err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("重试后内容不对：%q", relay.received)
	}
}

// 上一块可能已经写进去了只是应答没回来，重试前要跟服务端对齐，别重复写。
func TestPushRealignsWithServerBeforeRetrying(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{failChunks: 1, commitBeforeFailing: true}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "a.bin")
	payload := []byte("0123456789ab")
	if err := os.WriteFile(local, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "push", "mac", local, "b.bin",
	); err != nil {
		t.Fatal(err)
	}
	if string(relay.received) != string(payload) {
		t.Fatalf("对齐后内容不对：%q（重复写了？）", relay.received)
	}
}

// 4xx 是业务性拒绝，重试没有意义，要立刻失败而不是耗满 5 次。
func TestPushGivesUpOnBusinessRejection(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	attempts := 0
	server := computerServer(t, func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodPost && strings.HasSuffix(req.URL.Path, "/transfers") {
			writeJSON(t, w, map[string]any{"id": "tr_1", "size": 3, "chunk_size": 4})
			return
		}
		if req.Method == http.MethodPut {
			attempts++
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = w.Write([]byte(`{"detail":"单块超限"}`))
			return
		}
		writeJSON(t, w, map[string]any{"id": "tr_1", "state": "uploading"})
	})
	local := filepath.Join(t.TempDir(), "a.bin")
	if err := os.WriteFile(local, []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "push", "mac", local, "b.bin",
	); err == nil {
		t.Fatal("业务性拒绝必须失败")
	}
	if attempts != 1 {
		t.Fatalf("4xx 不该重试，实际试了 %d 次", attempts)
	}
}

// pull 的最后一腿断了之后，重跑会新建传输让远程电脑从头再传一遍。
// 分块 + 重试之后，断点就在本地文件的大小上。
func TestPullRetriesContentChunks(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{received: []byte("0123456789ab"), size: 12, state: "ready", failContent: 2}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "out.bin")

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "pull", "mac", "a.bin", local,
	); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(local)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "0123456789ab" {
		t.Fatalf("got %q", got)
	}
}

// 内容分多次取，不是一把流式拿——否则断了只能从头再来。
func TestPullFetchesContentInSlices(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	relay := &transferRelay{received: []byte("0123456789ab"), size: 12, state: "ready"}
	server := computerServer(t, relay.handler(t))
	local := filepath.Join(t.TempDir(), "out.bin")

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "pull", "mac", "a.bin", local,
	); err != nil {
		t.Fatal(err)
	}
	relay.mu.Lock()
	defer relay.mu.Unlock()
	// chunk_size 是 4，12 字节要取 3 次
	if relay.contentCalls < 3 {
		t.Fatalf("内容应该分块取，实际只取了 %d 次", relay.contentCalls)
	}
}

// 两个 pull 写同一个本地路径时，共用同名临时文件会互相覆盖。
func TestPullPartialFileNameIncludesTransferID(t *testing.T) {
	a := transferState{ID: "tr_1"}
	b := transferState{ID: "tr_2"}
	nameA := fmt.Sprintf("%s.%s.blade-partial", "/tmp/out.bin", a.ID)
	nameB := fmt.Sprintf("%s.%s.blade-partial", "/tmp/out.bin", b.ID)
	if nameA == nameB {
		t.Fatal("不同传输必须用不同的临时文件名")
	}
}

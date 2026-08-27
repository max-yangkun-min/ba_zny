package cmd

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func opsServer(
	t *testing.T, path string, reply any, captured *map[string]any,
) *httptest.Server {
	t.Helper()
	return computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != path {
			t.Fatalf("path = %s, want %s", r.URL.Path, path)
		}
		if captured != nil {
			if err := json.NewDecoder(r.Body).Decode(captured); err != nil {
				t.Fatal(err)
			}
		}
		writeJSON(t, w, reply)
	})
}

func TestRemoteExecSendsCommandAndPrintsOutput(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]any
	server := opsServer(t,
		"/api/sessions/s1/computers/mac-studio/exec",
		map[string]any{"output": "hello\n", "exit_code": 0, "execution_id": "x", "cwd": "/Users/kim"},
		&body,
	)

	out, err := runRootForTest(t, server.URL, "remote-computer", "exec", "mac-studio", "--", "echo", "hello")
	if err != nil {
		t.Fatal(err)
	}
	if body["command"] != "echo hello" {
		t.Fatalf("command = %v", body["command"])
	}
	if body["execution_id"] == "" || body["execution_id"] == nil {
		t.Fatal("CLI 必须自己生成 execution_id，否则 Ctrl-C 没法把取消送到对的执行上")
	}
	if !strings.Contains(out, "hello") {
		t.Fatalf("output = %q", out)
	}
}

func TestRemoteExecPassesCwdTimeoutAndEnv(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]any
	server := opsServer(t,
		"/api/sessions/s1/computers/dmi_1/exec",
		map[string]any{"output": "", "exit_code": 0, "execution_id": "x", "cwd": "/opt"},
		&body,
	)

	if _, err := runRootForTest(t, server.URL, "remote-computer", "exec", "dmi_1",
		"--cwd", "/opt", "--timeout", "30", "--env", "A=1", "--env", "B=2", "--", "pwd",
	); err != nil {
		t.Fatal(err)
	}
	if body["cwd"] != "/opt" {
		t.Fatalf("cwd = %v", body["cwd"])
	}
	if body["timeout_sec"] != float64(30) {
		t.Fatalf("timeout_sec = %v", body["timeout_sec"])
	}
	env, _ := body["env"].(map[string]any)
	if env["A"] != "1" || env["B"] != "2" {
		t.Fatalf("env = %v", env)
	}
}

func TestRemoteExecHTTPTimeoutCoversRemoteExecution(t *testing.T) {
	tests := []struct {
		name           string
		timeoutSeconds int
		want           time.Duration
	}{
		{name: "default", timeoutSeconds: 0, want: 150 * time.Second},
		{name: "negative uses default", timeoutSeconds: -1, want: 150 * time.Second},
		{name: "explicit", timeoutSeconds: 30, want: 60 * time.Second},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := remoteExecHTTPTimeout(tt.timeoutSeconds); got != tt.want {
				t.Fatalf("remoteExecHTTPTimeout(%d) = %v, want %v", tt.timeoutSeconds, got, tt.want)
			}
		})
	}
}

func TestRemoteExecRejectsMalformedEnv(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	_, err := runRootForTest(t, "http://127.0.0.1:1", "remote-computer", "exec", "mac",
		"--env", "NOEQUALS", "--", "echo", "hi")
	if err == nil || !strings.Contains(err.Error(), "KEY=VALUE") {
		t.Fatalf("err = %v", err)
	}
}

// 远程退出码要透传，否则调用方没法按远程命令的成败分支。
func TestRemoteExecPropagatesNonZeroExit(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/exec",
		map[string]any{"output": "boom\n", "exit_code": 3, "execution_id": "x", "cwd": "/"},
		nil,
	)
	out, err := runRootForTest(t, server.URL, "remote-computer", "exec", "mac", "--", "false")
	if err == nil {
		t.Fatal("非零退出码必须变成错误")
	}
	if !strings.Contains(out, "boom") {
		t.Fatalf("失败时也要把输出交出去: %q", out)
	}
}

func TestRemoteExecReportsTimeout(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/exec",
		map[string]any{"output": "", "exit_code": 0, "timed_out": true, "execution_id": "x", "cwd": "/"},
		nil,
	)
	out, err := runRootForTest(t, server.URL, "remote-computer", "exec", "mac", "--", "sleep 999")
	if err == nil {
		t.Fatal("超时必须变成错误")
	}
	if !strings.Contains(out, "超时") {
		t.Fatalf("output = %q", out)
	}
}

func TestRemoteLsRendersDirectoriesWithSlash(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/list",
		map[string]any{"path": "/Users/kim", "entries": []map[string]any{
			{"name": "proj", "is_dir": true},
			{"name": "notes.txt", "is_dir": false, "size": 12},
		}},
		nil,
	)
	out, err := runRootForTest(t, server.URL, "remote-computer", "ls", "mac")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "proj/") || !strings.Contains(out, "notes.txt\t12") {
		t.Fatalf("output = %q", out)
	}
}

func TestRemoteCatPrintsDecodedText(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/read",
		map[string]any{
			"path": "/Users/kim/a.txt", "size": 5,
			"content_base64": base64.StdEncoding.EncodeToString([]byte("hello")),
		},
		nil,
	)
	out, err := runRootForTest(t, server.URL, "remote-computer", "cat", "mac", "a.txt")
	if err != nil {
		t.Fatal(err)
	}
	if out != "hello" {
		t.Fatalf("output = %q", out)
	}
}

// 二进制内容打进智能体上下文只会浪费 token 且不可读，明确拒绝并指路。
func TestRemoteCatRefusesBinary(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/read",
		map[string]any{
			"path": "/Users/kim/a.bin", "size": 4,
			"content_base64": base64.StdEncoding.EncodeToString([]byte{0xff, 0xfe, 0x00, 0x01}),
		},
		nil,
	)
	if _, err := runRootForTest(t, server.URL, "remote-computer", "cat", "mac", "a.bin"); err == nil {
		t.Fatal("二进制必须被拒绝")
	} else if !strings.Contains(err.Error(), "二进制") {
		t.Fatalf("err = %v", err)
	}
}

func TestRemoteRmPassesRecursiveFlag(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]any
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/remove",
		map[string]any{"ok": true, "path": "/Users/kim/proj"},
		&body,
	)
	if _, err := runRootForTest(t, server.URL, "remote-computer", "rm", "mac", "proj", "-r"); err != nil {
		t.Fatal(err)
	}
	if body["recursive"] != true {
		t.Fatalf("recursive = %v", body["recursive"])
	}
}

func TestRemoteWriteReadsStdinAndBase64Encodes(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]any
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/write",
		map[string]any{"ok": true, "path": "/Users/kim/a.txt"},
		&body,
	)
	if _, err := runRootWithStdin(t, server.URL, "hi there",
		"remote-computer", "write", "mac", "a.txt"); err != nil {
		t.Fatal(err)
	}
	decoded, err := base64.StdEncoding.DecodeString(body["content_base64"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if string(decoded) != "hi there" {
		t.Fatalf("decoded = %q", decoded)
	}
}

func TestRemoteMvSendsSourceAndTarget(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]any
	server := opsServer(t,
		"/api/sessions/s1/computers/mac/fs/move",
		map[string]any{"ok": true, "path": "/Users/kim/b.txt"},
		&body,
	)
	if _, err := runRootForTest(t, server.URL, "remote-computer", "mv", "mac", "a.txt", "b.txt"); err != nil {
		t.Fatal(err)
	}
	if body["source"] != "a.txt" || body["target"] != "b.txt" {
		t.Fatalf("body = %v", body)
	}
}

func TestRemoteOpsRequireSessionID(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "")
	for _, args := range [][]string{
		{"remote-computer", "ls", "mac"},
		{"remote-computer", "stat", "mac", "a"},
		{"remote-computer", "mkdir", "mac", "a"},
	} {
		if _, err := runRootForTest(t, "http://127.0.0.1:1", args...); err == nil {
			t.Fatalf("%v 应该因为缺少 BLADE_SESSION_ID 失败", args)
		}
	}
}

// 服务端的 403（未启动）要原样传到用户面前，别被吞成泛泛的失败。
func TestRemoteOpsSurfaceNotStartedError(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"detail":"电脑「mac」尚未在本次对话中启动，先运行 blade remote-computer start"}`))
	})
	_, err := runRootForTest(t, server.URL, "remote-computer", "ls", "mac")
	if err == nil || !strings.Contains(err.Error(), "尚未在本次对话中启动") {
		t.Fatalf("err = %v", err)
	}
}

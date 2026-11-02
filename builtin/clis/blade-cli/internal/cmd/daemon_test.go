package cmd

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/daemon"
)

func TestSandboxDaemonTokenIsNotInherited(t *testing.T) {
	if os.Args[len(os.Args)-1] == "token-child" {
		if _, ok := os.LookupEnv("BLADE_SANDBOX_DAEMON_TOKEN"); ok {
			t.Fatal("child inherited daemon token")
		}
		return
	}
	t.Setenv("BLADE_SANDBOX_DAEMON_TOKEN", "sandbox-secret")
	if got := takeSandboxDaemonToken(); got != "sandbox-secret" {
		t.Fatalf("daemon token = %q", got)
	}
	if _, ok := os.LookupEnv("BLADE_SANDBOX_DAEMON_TOKEN"); ok {
		t.Fatal("daemon retained token in its environment")
	}
	for _, env := range [][]string{nil, os.Environ()} {
		child := exec.Command(os.Args[0], "-test.run=^TestSandboxDaemonTokenIsNotInherited$", "--", "token-child")
		child.Env = env
		output, err := child.Output()
		if err != nil {
			t.Fatalf("child inherited daemon token: %v: %s", err, output)
		}
	}
}

// blade daemon list 的版本要和 blade version 一样带 commit：
// dev 构建的版本号全是 "dev"，光看它分不出是哪次构建的二进制，
// 而自动更新和切版本恰恰要靠这个区分。
func TestDaemonVersionLabel(t *testing.T) {
	cases := []struct{ version, commit, want string }{
		{"dev", "bc3ad71d1", "dev (bc3ad71d1)"},
		{"v2610.0.0", "abc1234", "v2610.0.0 (abc1234)"},
		{"dev", "", "dev"},
		{"dev", "unknown", "dev"},
		{"dev", "0123456789abcdef", "dev (012345678)"},
		{"", "abc", "legacy"},
	}
	for _, tc := range cases {
		if got := daemon.VersionLabel(tc.version, tc.commit); got != tc.want {
			t.Fatalf("daemon.VersionLabel(%q,%q) = %q, want %q",
				tc.version, tc.commit, got, tc.want)
		}
	}
}

func TestDaemonStateLabel(t *testing.T) {
	for state, want := range map[string]string{
		"running":    "运行中",
		"dead":       "死掉了",
		"connecting": "连接中",
		"":           "连接中",
		"whatever":   "连接中",
	} {
		if got := daemonStateLabel(state); got != want {
			t.Fatalf("daemonStateLabel(%q) = %q, want %q", state, got, want)
		}
	}
}

// machine_id 是和设置页 / /api/daemon/instances 对上号的唯一依据，
// 列表里不能省——重排列的时候很容易顺手删掉。
func TestDaemonListHeadersCoverEveryIdentifyingField(t *testing.T) {
	src, err := os.ReadFile("daemon.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	for _, header := range []string{
		"\"ID\"", "\"PID\"", "状态", "\"BACKEND\"",
		"\"VERSION\"", "\"MACHINE_ID\"", "\"WORKSPACE\"",
	} {
		if !strings.Contains(text, header) {
			t.Fatalf("daemon list 少了 %s 这一列", header)
		}
	}
	if strings.Count(text, "%-10s  %-8s  %s  %-30s  %-22s  %-38s  %s") != 1 ||
		strings.Count(text, "%-10s  %-8d  %s  %-30s  %-22s  %-38s  %s") != 1 {
		t.Fatal("表头与数据行的列宽对不上")
	}
}

// 沙盒 runner daemon 不带 --sock，只带 --tcp。命令层必须把这种调用交给
// daemon.Run 进入 listen 模式，而不是打印帮助后成功退出。
func TestDaemonCommandAcceptsTCPOnly(t *testing.T) {
	t.Setenv("BLADE_SANDBOX_DAEMON_TOKEN", "")
	cmd := newDaemonCmd()
	cmd.SetArgs([]string{"--tcp", "127.0.0.1:0", "--workspace", t.TempDir(), "--home", t.TempDir()})
	err := cmd.Execute()
	if err == nil || !strings.Contains(err.Error(), "tcp token is required") {
		t.Fatalf("tcp-only dispatch did not reach daemon.Run: err=%v", err)
	}
}

func TestDaemonCommandAcceptsRuntimeSocketOnly(t *testing.T) {
	t.Setenv("BLADE_SANDBOX_DAEMON_TOKEN", "")
	cmd := newDaemonCmd()
	cmd.SetArgs([]string{"--runtime-sock", filepath.Join(t.TempDir(), "runtime.sock")})
	err := cmd.Execute()
	if err == nil || !strings.Contains(err.Error(), "runtime socket token is required") {
		t.Fatalf("runtime socket dispatch did not reach daemon.Run: %v", err)
	}
}

// 完全没有任何监听参数时仍然只打印帮助，不视为合法启动。
func TestDaemonCommandWithoutListenChannelPrintsHelp(t *testing.T) {
	cmd := newDaemonCmd()
	cmd.SetArgs(nil)
	if err := cmd.Execute(); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

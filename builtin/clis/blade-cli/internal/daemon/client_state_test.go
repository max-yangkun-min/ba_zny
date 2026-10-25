package daemon

import (
	"encoding/json"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDeriveClientState(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	fresh := now.Add(-10 * time.Second).Unix()
	stale := now.Add(-linkStaleAfter - time.Second).Unix()

	cases := []struct {
		name  string
		info  daemonPIDInfo
		alive bool
		want  string
	}{
		{"进程已退出", daemonPIDInfo{Linked: StateRunning, LinkedAt: fresh}, false, StateDead},
		{"刚启动还没连上", daemonPIDInfo{Linked: StateConnecting, LinkedAt: fresh}, true, StateConnecting},
		{"连着且心跳新鲜", daemonPIDInfo{Linked: StateRunning, LinkedAt: fresh}, true, StateRunning},
		{"心跳过期", daemonPIDInfo{Linked: StateRunning, LinkedAt: stale}, true, StateConnecting},
		{"老记录无状态字段", daemonPIDInfo{}, true, StateConnecting},
		{"有状态无时间戳", daemonPIDInfo{Linked: StateRunning}, true, StateRunning},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := deriveClientState(tc.info, tc.alive, now); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func writeTestPID(t *testing.T, home string, info daemonPIDInfo) string {
	t.Helper()
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "daemon-"+info.MachineID+"-k.pid")
	data, err := json.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// 死掉的必须留在列表里：直接删掉的话用户永远看不到"它死了"这个事实，
// 只会觉得 daemon 凭空消失。
func TestListClientsKeepsDeadEntries(t *testing.T) {
	home := t.TempDir()
	writeTestPID(t, home, daemonPIDInfo{
		PID: 999999, MachineID: "gone", Linked: StateRunning, LinkedAt: time.Now().Unix(),
	})
	writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "alive", Linked: StateRunning, LinkedAt: time.Now().Unix(),
	})

	byMachine := map[string]string{}
	for _, c := range ListClients(home) {
		byMachine[c.MachineID] = c.State
	}
	if byMachine["gone"] != StateDead {
		t.Fatalf("已退出的进程应为 dead，实际 %q", byMachine["gone"])
	}
	if byMachine["alive"] != StateRunning {
		t.Fatalf("活着且心跳新鲜的应为 running，实际 %q", byMachine["alive"])
	}
}

func TestPruneRemovesOnlyDeadRecords(t *testing.T) {
	home := t.TempDir()
	deadPath := writeTestPID(t, home, daemonPIDInfo{PID: 999999, MachineID: "gone"})
	alivePath := writeTestPID(t, home, daemonPIDInfo{PID: os.Getpid(), MachineID: "alive"})

	if removed := PruneDeadClients(home); removed != 1 {
		t.Fatalf("removed = %d, want 1", removed)
	}
	if _, err := os.Stat(deadPath); !os.IsNotExist(err) {
		t.Fatal("死记录没清掉")
	}
	if _, err := os.Stat(alivePath); err != nil {
		t.Fatal("活着的记录不该被清掉")
	}
}

func TestMarkLinkStateUpdatesTheRecord(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "k"}
	if err := writePIDFile(cfg, os.Getpid()); err != nil {
		t.Fatal(err)
	}
	info, _ := readPIDInfo(daemonPIDPath(cfg))
	if info.Linked != StateConnecting {
		t.Fatalf("初始状态应为 connecting，实际 %q", info.Linked)
	}

	markLinkState(cfg, StateRunning)
	info, _ = readPIDInfo(daemonPIDPath(cfg))
	if info.Linked != StateRunning || info.LinkedAt == 0 {
		t.Fatalf("info = %+v", info)
	}
}

func TestMarkLinkStateIgnoresAMissingRecord(t *testing.T) {
	cfg := ClientConfig{BladeHome: t.TempDir(), MachineID: "m1", Key: "k"}
	markLinkState(cfg, StateRunning)
	if _, err := os.Stat(daemonPIDPath(cfg)); !os.IsNotExist(err) {
		t.Fatal("不该创建记录")
	}
}

// 最危险的一条：进程异常退出后 PID 被系统回收给别的程序，这条记录不能再授权
// 对那个 PID 发信号——SIGTERM 还会升级到 SIGKILL，会打死无关进程。
func TestStaleRecordCannotAuthorizeSignals(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	recycled := daemonPIDInfo{
		PID:     os.Getpid(),
		AliveAt: now.Add(-aliveStaleAfter - time.Minute).Unix(),
	}
	if _, safe := signalTarget(recycled, now); safe {
		t.Fatal("存活戳过期的记录不该被允许发信号")
	}
}

func TestFreshRecordAuthorizesSignals(t *testing.T) {
	now := time.Now()
	live := daemonPIDInfo{PID: os.Getpid(), AliveAt: now.Unix()}
	target, safe := signalTarget(live, now)
	if !safe || target != os.Getpid() {
		t.Fatalf("safe=%v target=%d", safe, target)
	}
}

// 升级不能把用户正在跑的 daemon 变成不可管理：老记录没有存活戳，退回旧行为。
func TestLegacyRecordWithoutStampStillWorks(t *testing.T) {
	now := time.Now()
	legacy := daemonPIDInfo{PID: os.Getpid()}
	if _, safe := signalTarget(legacy, now); !safe {
		t.Fatal("老记录应该退回 PID 存在即可的旧行为")
	}
	if got := deriveClientState(legacy, true, now); got == StateDead {
		t.Fatal("老记录不该被判成死掉了")
	}
}

func TestStaleStampShowsAsDead(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	wedged := daemonPIDInfo{
		PID: os.Getpid(), Linked: StateRunning, LinkedAt: now.Unix(),
		AliveAt: now.Add(-aliveStaleAfter - time.Minute).Unix(),
	}
	if got := deriveClientState(wedged, true, now); got != StateDead {
		t.Fatalf("got %q, want dead", got)
	}
}

func TestKillAllSkipsStaleRecordsButStillCleansThem(t *testing.T) {
	home := t.TempDir()
	stale := time.Now().Add(-aliveStaleAfter - time.Minute).Unix()
	path := writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "recycled", AliveAt: stale,
	})

	if killed := KillAllClients(home); killed != 0 {
		t.Fatalf("不该对过期记录发信号，killed=%d", killed)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("记录本身仍然要清掉")
	}
}

func TestTouchAliveRefreshesTheStamp(t *testing.T) {
	home := t.TempDir()
	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "k"}
	if err := writePIDFile(cfg, os.Getpid()); err != nil {
		t.Fatal(err)
	}
	info, _ := readPIDInfo(daemonPIDPath(cfg))
	info.AliveAt = 1
	data, _ := json.Marshal(info)
	if err := os.WriteFile(daemonPIDPath(cfg), data, 0o600); err != nil {
		t.Fatal(err)
	}

	touchAlive(cfg)
	refreshed, _ := readPIDInfo(daemonPIDPath(cfg))
	if refreshed.AliveAt <= 1 {
		t.Fatalf("存活戳没刷新：%d", refreshed.AliveAt)
	}
}

// --backend 接受 ws://，但大文件传输走的是 net/http——拿 ws:// 发请求会报
// unsupported protocol scheme，控制连接连得好好的、push/pull 却全挂。
func TestHTTPBaseURLNormalizesScheme(t *testing.T) {
	cases := map[string]string{
		"ws://host:8020":               "http://host:8020",
		"wss://ba.example.com":         "https://ba.example.com",
		"http://host:8020":             "http://host:8020",
		"https://ba.example.com":       "https://ba.example.com",
		"http://host:8020/":            "http://host:8020",
		"https://ba.example.com/x?y=1": "https://ba.example.com",
	}
	for in, want := range cases {
		got, err := httpBaseURL(in)
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if got != want {
			t.Fatalf("httpBaseURL(%q) = %q, want %q", in, got, want)
		}
	}
}

// api_url 和大文件传输基址是同一个概念，必须算出同一个值。
func TestWSURLCarriesTheSameHTTPBase(t *testing.T) {
	for _, backend := range []string{"ws://host:8020", "https://ba.example.com/"} {
		raw, err := buildWSURL(backend, "k", "", "", "", "m", "v")
		if err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		want, _ := httpBaseURL(backend)
		if got := u.Query().Get("api_url"); got != want {
			t.Fatalf("backend %q: api_url = %q, want %q", backend, got, want)
		}
	}
}

func TestRecordIDIsStableAndDistinguishesKeys(t *testing.T) {
	a := recordID("machine-1", "dk_aaa")
	if a != recordID("machine-1", "dk_aaa") {
		t.Fatal("同样的输入必须得到同样的 id")
	}
	if a == recordID("machine-1", "dk_bbb") {
		t.Fatal("同一台机器上连不同后端的 daemon 必须区分开")
	}
	if len(a) != 8 {
		t.Fatalf("id 长度 = %d", len(a))
	}
}

func TestFindRecordAcceptsIDAndPID(t *testing.T) {
	home := t.TempDir()
	writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "m1", Key: "dk_a", AliveAt: time.Now().Unix(),
	})
	want := recordID("m1", "dk_a")

	byID, ok := FindRecord(home, want)
	if !ok || byID.ID != want {
		t.Fatalf("按 id 找不到：%+v", byID)
	}
	byPID, ok := FindRecord(home, strconv.Itoa(os.Getpid()))
	if !ok || byPID.ID != want {
		t.Fatalf("按 pid 找不到：%+v", byPID)
	}
	if _, ok := FindRecord(home, "nope"); ok {
		t.Fatal("不存在的 ref 不该命中")
	}
}

// restart 时旧进程退出会把自己的记录删掉；要求文件必须存在的话，restart 会变成
// "停掉了、记录没了、也没起来"——最糟的结果。
func TestWriteRecordCreatesTheFileWhenItIsGone(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "daemon-m1-dk_a.pid")
	record := ClientStatus{
		Path: path, Backend: "http://x", Key: "dk_a",
		MachineID: "m1", Workspace: "/tmp/ws",
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("前提：文件不存在")
	}
	if err := writeRecordAt(path, 4242, record); err != nil {
		t.Fatal(err)
	}
	got, ok := readPIDInfo(path)
	if !ok {
		t.Fatal("记录没写出来")
	}
	if got.PID != 4242 || got.Backend != "http://x" || got.Workspace != "/tmp/ws" {
		t.Fatalf("配置没留住：%+v", got)
	}
	if got.Version != Version || got.Commit != Commit {
		t.Fatalf("版本应该换成当前二进制的：%+v", got)
	}
	if got.Linked != StateConnecting {
		t.Fatalf("新起来的应该是 connecting：%q", got.Linked)
	}
}

func TestListReportsTheRecordPath(t *testing.T) {
	home := t.TempDir()
	path := writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "m1", Key: "dk_a", AliveAt: time.Now().Unix(),
	})
	clients := ListClients(home)
	if len(clients) != 1 || clients[0].Path != path {
		t.Fatalf("记录要带上自己的文件路径：%+v", clients)
	}
}

// 没传 --workspace 时，记录里必须存解析后的绝对路径，不能是空。
//
// 空的话 restart 不带这个参数，子进程改用 os.Getwd()——工作区会被悄悄挪到
// 执行 restart 时所在的目录，而且不报任何错。
func TestRunClientRecordsResolvedWorkspace(t *testing.T) {
	home := t.TempDir()
	work := t.TempDir()
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(cwd) })
	if err := os.Chdir(work); err != nil {
		t.Fatal(err)
	}

	cfg := ClientConfig{BladeHome: home, MachineID: "m1", Key: "dk_a"}
	resolved := cfg.Workspace
	if resolved == "" {
		resolved, _ = os.Getwd()
	}
	resolved, _ = filepath.Abs(resolved)
	cfg.Workspace = resolved

	if err := writePIDFile(cfg, os.Getpid()); err != nil {
		t.Fatal(err)
	}
	info, ok := readPIDInfo(daemonPIDPath(cfg))
	if !ok {
		t.Fatal("记录没写出来")
	}
	if info.Workspace == "" {
		t.Fatal("工作区不能是空——restart 会据此丢掉 --workspace")
	}
	if !filepath.IsAbs(info.Workspace) {
		t.Fatalf("工作区必须是绝对路径：%q", info.Workspace)
	}
}

// RunClient 必须把解析后的工作区回填进 cfg，否则写记录时拿到的还是命令行原样。
func TestRunClientBackfillsWorkspaceIntoConfig(t *testing.T) {
	src, err := os.ReadFile("client.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "cfg.Workspace = workspace") {
		t.Fatal("RunClient 里缺少 cfg.Workspace 回填；记录会存成空工作区")
	}
}

// kill 之后记录要留着，否则 start <ID> 找不到主动停掉的 daemon——
// 而"停了再起来"恰恰是 start 最常见的用途。
func TestKillKeepsTheRecordForStart(t *testing.T) {
	home := t.TempDir()
	path := writeTestPID(t, home, daemonPIDInfo{
		PID: os.Getpid(), MachineID: "m1", Key: "dk_a",
		Backend: "http://x", Workspace: "/tmp/ws",
		Linked: StateRunning, LinkedAt: time.Now().Unix(), AliveAt: time.Now().Unix(),
	})
	info, _ := readPIDInfo(path)
	markStopped(path, info)

	after, ok := readPIDInfo(path)
	if !ok {
		t.Fatal("记录必须留着")
	}
	if after.Backend != "http://x" || after.Workspace != "/tmp/ws" {
		t.Fatalf("配置要保留下来供 start 还原：%+v", after)
	}
	if _, safe := signalTarget(after, time.Now()); safe {
		t.Fatal("已停止的记录不该再授权发信号")
	}
}

// The helper owns no sockets or files and exits as soon as its stdin closes.
func TestDaemonSingletonChild(t *testing.T) {
	if len(os.Args) > 1 && os.Args[len(os.Args)-1] == "hold-singleton" {
		_, _ = io.Copy(io.Discard, os.Stdin)
	}
}

func TestManagedClientSingletonOwnership(t *testing.T) {
	for _, mode := range []string{"live", "legacy", "dead", "stale", "stopped"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv(daemonHandoverEnv, "")
			child := exec.Command(os.Args[0], "-test.run=^TestDaemonSingletonChild$", "--", "hold-singleton")
			input, err := child.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = input.Close(); _ = child.Process.Kill(); _ = child.Wait() })
			pid := child.Process.Pid
			info := daemonPIDInfo{PID: pid, MachineID: "singleton", Key: "k", AliveAt: time.Now().Unix()}
			switch mode {
			case "legacy":
				info.AliveAt = 0
			case "dead":
				_ = child.Process.Kill()
				_ = child.Wait()
			case "stale":
				info.AliveAt = time.Now().Add(-aliveStaleAfter - time.Second).Unix()
			case "stopped":
				info.Linked = StateStopped
			}
			cfg := ClientConfig{BladeHome: t.TempDir(), MachineID: "singleton", Key: "k", Managed: true}
			path := writeTestPID(t, cfg.BladeHome, info)
			err = claimClientSingleton(cfg)
			if mode == "live" || mode == "legacy" {
				if err == nil {
					t.Fatal("a live independent daemon must retain ownership")
				}
				got, ok := readPIDInfo(path)
				if !ok || got.PID != pid || got.Managed {
					t.Fatal("independent record changed")
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				got, ok := readPIDInfo(path)
				if !ok || got.PID != os.Getpid() || !got.Managed {
					t.Fatal("stale record prevented managed ownership")
				}
			}
			if mode != "dead" && !processAlive(pid) {
				t.Fatal("an unrelated process was stopped")
			}
		})
	}
}

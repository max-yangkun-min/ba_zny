package daemon

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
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
		// 进程没了就是死掉了，它自己记的状态不作数
		{"进程已退出", daemonPIDInfo{Linked: StateRunning, LinkedAt: fresh}, false, StateDead},
		{"刚启动还没连上", daemonPIDInfo{Linked: StateConnecting, LinkedAt: fresh}, true, StateConnecting},
		{"连着且心跳新鲜", daemonPIDInfo{Linked: StateRunning, LinkedAt: fresh}, true, StateRunning},
		// 卡死或悄悄掉线时说"运行中"是在骗人
		{"心跳过期", daemonPIDInfo{Linked: StateRunning, LinkedAt: stale}, true, StateConnecting},
		// 老版本写的 pid 文件没有这两个字段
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
	// 刚落地时还没连上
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
	markLinkState(cfg, StateRunning) // 不该 panic，也不该凭空造出记录
	if _, err := os.Stat(daemonPIDPath(cfg)); !os.IsNotExist(err) {
		t.Fatal("不该创建记录")
	}
}

// 最危险的一条：进程异常退出后 PID 被系统回收给别的程序，这条记录不能再授权
// 对那个 PID 发信号——SIGTERM 还会升级到 SIGKILL，会打死无关进程。
func TestStaleRecordCannotAuthorizeSignals(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	recycled := daemonPIDInfo{
		PID:     os.Getpid(), // 假装这个 PID 被回收给了别的程序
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
	// 进程还在，但它已经不再刷存活戳了——卡死或者根本不是我们的进程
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
	// 手动置旧，再刷新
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

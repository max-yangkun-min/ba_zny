package daemon

import (
	"encoding/json"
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

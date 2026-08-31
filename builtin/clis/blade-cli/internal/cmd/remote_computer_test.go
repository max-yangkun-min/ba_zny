package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func computerFixture(label string, online, enabled, primary bool) map[string]any {
	lastSeen := time.Now().Add(-30 * time.Second)
	if !online {
		lastSeen = time.Now().Add(-72 * time.Hour)
	}
	return map[string]any{
		"id":             "dmi_" + label,
		"label":          label,
		"os":             "darwin",
		"arch":           "arm64",
		"home":           "/Users/kim",
		"workspace":      "/Users/kim/work",
		"allowed_paths":  []string{"~/"},
		"daemon_version": "dev (bc3ad71d1)",
		"created_at":     time.Now().Format(time.RFC3339),
		"last_seen_at":   lastSeen.Format(time.RFC3339),
		"online":         online,
		"enabled":        enabled,
		"is_primary":     primary,
	}
}

func computerServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func TestRemoteComputerListShowsBothColumns(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/sessions/s1/computers" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		writeJSON(t, w, map[string]any{"computers": []map[string]any{
			computerFixture("mac-studio", true, true, false),
			computerFixture("win-lab", false, true, false),
			computerFixture("old-box", true, false, false),
		}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "在线") || !strings.Contains(out, "本会话可用") {
		t.Fatalf("missing columns:\n%s", out)
	}
	// 已启动的排在前面：手边有什么要一眼看到
	macIdx := strings.Index(out, "mac-studio")
	oldIdx := strings.Index(out, "old-box")
	if macIdx < 0 || oldIdx < 0 || macIdx > oldIdx {
		t.Fatalf("enabled rows should sort first:\n%s", out)
	}
	if !strings.Contains(out, "3 天前") {
		t.Fatalf("offline computer should show a human last-seen:\n%s", out)
	}
}

func TestRemoteComputerListMarksPrimaryRuntime(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(t, w, map[string]any{"computers": []map[string]any{
			computerFixture("mac-studio", true, true, true),
		}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "主运行时") {
		t.Fatalf("primary runtime not marked:\n%s", out)
	}
}

func TestRemoteComputerListEmptyGuidesToSettings(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(t, w, map[string]any{"computers": []map[string]any{}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "设置页") {
		t.Fatalf("empty state should guide the user:\n%s", out)
	}
}

func TestRemoteComputerListJSON(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(t, w, map[string]any{"computers": []map[string]any{
			computerFixture("mac-studio", true, false, false),
		}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var payload computerList
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("json output: %v\n%s", err, out)
	}
	if len(payload.Computers) != 1 || payload.Computers[0].Label != "mac-studio" {
		t.Fatalf("unexpected payload: %+v", payload.Computers)
	}
	if payload.Computers[0].Online != true || payload.Computers[0].Enabled != false {
		t.Fatalf("both columns must survive json output: %+v", payload.Computers[0])
	}
}

func TestRemoteComputerInfoShowsAnchors(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/s1/computers/mac-studio" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, computerFixture("mac-studio", true, true, false))
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "info", "mac-studio")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"/Users/kim", "/Users/kim/work", "darwin/arm64", "主目录"} {
		if !strings.Contains(out, want) {
			t.Fatalf("info missing %q:\n%s", want, out)
		}
	}
}

func TestRemoteComputerStartSendsEnabledTrue(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]bool
	server := computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/api/sessions/s1/computers/mac-studio/enabled" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, computerFixture("mac-studio", true, true, false))
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "start", "mac-studio")
	if err != nil {
		t.Fatal(err)
	}
	if body["enabled"] != true {
		t.Fatalf("body = %+v", body)
	}
	if !strings.Contains(out, "已启动") {
		t.Fatalf("output = %q", out)
	}
}

func TestRemoteComputerStartOfflineSaysSo(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(t, w, computerFixture("win-lab", false, true, false))
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "start", "win-lab")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "离线") {
		t.Fatalf("offline start should say so: %q", out)
	}
}

func TestRemoteComputerStopSendsEnabledFalse(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	var body map[string]bool
	server := computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, computerFixture("mac-studio", true, false, false))
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "stop", "mac-studio")
	if err != nil {
		t.Fatal(err)
	}
	if body["enabled"] != false {
		t.Fatalf("body = %+v", body)
	}
	if !strings.Contains(out, "已停用") {
		t.Fatalf("output = %q", out)
	}
}

func TestRemoteComputerSessionFlagOverridesEnv(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "from-env")
	server := computerServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/sessions/from-flag/computers" {
			t.Fatalf("path = %s", r.URL.Path)
		}
		writeJSON(t, w, map[string]any{"computers": []map[string]any{}})
	})

	if _, err := runRootForTest(
		t, server.URL, "remote-computer", "list", "--session", "from-flag",
	); err != nil {
		t.Fatal(err)
	}
}

func TestRemoteComputerRequiresSessionID(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "")
	if _, err := runRootForTest(t, "http://127.0.0.1:1", "remote-computer", "list"); err == nil {
		t.Fatal("expected an error without BLADE_SESSION_ID")
	} else if !strings.Contains(err.Error(), "BLADE_SESSION_ID") {
		t.Fatalf("error should name the missing variable: %v", err)
	}
}

func TestRemoteComputerSurfacesServerErrors(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"detail":"有 2 台电脑都叫「mac」，请改用 id 指定：dmi_1、dmi_2"}`))
	})

	_, err := runRootForTest(t, server.URL, "remote-computer", "info", "mac")
	if err == nil {
		t.Fatal("expected an error")
	}
	if !strings.Contains(err.Error(), "dmi_1") {
		t.Fatalf("server detail should reach the user: %v", err)
	}
}

// 电脑的名字、路径、系统、版本全部由远程 daemon 上报，是外部输入，
// 不能带着控制字符直接进终端。
func TestTerminalSafeStripsControlCharacters(t *testing.T) {
	cases := map[string]struct{ in, want string }{
		"c0-escape": {"mac\x1b[31m-studio\n", "mac[31m-studio"},
		"del":       {"mac\x7flab", "maclab"},
		// U+009B 是单字符 CSI：认它的终端上一个字符就能起一段转义序列。
		"c1-csi":   {"mac\u009b31mlab", "mac31mlab"},
		"c1-range": {"mac\u0085lab", "maclab"},
		"kept":     {"老王的 Mac-1.0", "老王的 Mac-1.0"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if got := terminalSafe(tc.in); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

// 这条盯的是"清洗是否收口"：新加字段时不该还要记得单独清洗一次。
func TestRenderingSanitizesEveryDaemonReportedField(t *testing.T) {
	evil := "\x1b[31m\n伪造的一行"
	c := computer{
		ID:            "dmi_1",
		Label:         "mac" + evil,
		OS:            "darwin" + evil,
		Arch:          "arm64" + evil,
		Home:          "/Users/kim" + evil,
		Workspace:     "/Users/kim/work" + evil,
		AllowedPaths:  []string{"~/" + evil},
		DaemonVersion: "1.2.3" + evil,
		LastSeenAt:    "not-a-time" + evil,
		Online:        true,
		Enabled:       true,
	}

	for name, out := range map[string]string{
		"info":   renderComputerInfo(c),
		"list":   renderComputerList(computerList{Computers: []computer{c}}),
		"toggle": renderComputerToggle(c),
	} {
		if strings.ContainsAny(out, "\x1b") {
			t.Fatalf("%s 输出里残留 ESC: %q", name, out)
		}
		if strings.Contains(out, "\n伪造的一行") {
			t.Fatalf("%s 允许换行伪造整行输出: %q", name, out)
		}
	}
}

// --json 走的是另一条路径，要的是数据保真，不该被清洗。
func TestJSONOutputKeepsRawDaemonValues(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		row := computerFixture("mac-studio", true, true, false)
		row["workspace"] = "/Users/kim\x1b[31m/work"
		writeJSON(t, w, map[string]any{"computers": []map[string]any{row}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var payload computerList
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Computers[0].Workspace != "/Users/kim\x1b[31m/work" {
		t.Fatalf("json 输出被清洗了: %q", payload.Computers[0].Workspace)
	}
}

func TestHumanizeSince(t *testing.T) {
	now := time.Date(2026, 8, 26, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{"empty", "", "从未"},
		{"seconds", now.Add(-30 * time.Second).Format(time.RFC3339), "刚刚"},
		{"minutes", now.Add(-5 * time.Minute).Format(time.RFC3339), "5 分钟前"},
		{"hours", now.Add(-3 * time.Hour).Format(time.RFC3339), "3 小时前"},
		{"days", now.Add(-72 * time.Hour).Format(time.RFC3339), "3 天前"},
		{"garbage", "not-a-time", "not-a-time"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := humanizeSince(tc.input, now); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

// runRootWithStdin 与 runRootForTest 相同，另外把 input 作为标准输入喂给命令。
func runRootWithStdin(t *testing.T, apiURL, input string, args ...string) (string, error) {
	t.Helper()
	t.Setenv("BLADE_API_URL", apiURL)
	t.Setenv("BLADE_API_TOKEN", "test-token")
	flagJSON = false
	flagJQ = ""
	flagAPIURL = ""
	flagAPITok = ""

	root := NewRoot()
	root.SetArgs(args)
	root.SetIn(strings.NewReader(input))
	var out strings.Builder
	root.SetOut(&out)
	root.SetErr(&out)
	err := root.Execute()
	return out.String(), err
}

// 电脑列表要能看出那台机器上的 daemon 是哪个版本——切版本和排查问题都靠它。
func TestRemoteComputerListShowsDaemonVersion(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := computerServer(t, func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(t, w, map[string]any{"computers": []map[string]any{
			computerFixture("mac-studio", true, true, false),
		}})
	})

	out, err := runRootForTest(t, server.URL, "remote-computer", "list")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "连接程序") {
		t.Fatalf("缺少版本列：\n%s", out)
	}
	if !strings.Contains(out, "dev (bc3ad71d1)") {
		t.Fatalf("版本没显示出来：\n%s", out)
	}
}

func TestDaemonVersionOfFallsBackWhenUnknown(t *testing.T) {
	if got := daemonVersionOf(computer{}); got != "未知" {
		t.Fatalf("got %q", got)
	}
	if got := daemonVersionOf(computer{DaemonVersion: "dev (abc)"}); got != "dev (abc)" {
		t.Fatalf("got %q", got)
	}
}

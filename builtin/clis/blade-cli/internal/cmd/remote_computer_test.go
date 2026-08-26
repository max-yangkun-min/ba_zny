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
		"daemon_version": "1.2.3",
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

// label 来自远程机器的 hostname，是用户可控字符串，不能带着控制字符直接进终端。
func TestSanitizeComputerLabelStripsControlCharacters(t *testing.T) {
	got := sanitizeComputerLabel("mac\x1b[31m-studio\n")
	if got != "mac[31m-studio" {
		t.Fatalf("got %q", got)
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

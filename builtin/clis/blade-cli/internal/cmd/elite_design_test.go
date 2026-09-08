package cmd

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// eliteDesignTaskServer 起一个只认看板卡片读写的假服务端，供本文件各用例复用。
func eliteDesignTaskServer(t *testing.T, task map[string]any, captured *map[string]any) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/agent-board/projects/7/board-tasks":
			defer func() { _ = r.Body.Close() }()
			raw, _ := io.ReadAll(r.Body)
			if captured != nil {
				if err := json.Unmarshal(raw, captured); err != nil {
					t.Fatalf("bad request body: %v", err)
				}
			}
			writeJSON(t, w, task)
		case r.Method == http.MethodGet && r.URL.Path == "/api/agent-board/projects/7/board-tasks/12":
			writeJSON(t, w, task)
		default:
			http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
		}
	}))
}

func TestEliteDesignCreateDispatchesBoardTask(t *testing.T) {
	var captured map[string]any
	task := map[string]any{
		"id": 12, "project_id": 7, "title": "二手书交易", "status": "todo",
	}
	server := eliteDesignTaskServer(t, task, &captured)
	defer server.Close()

	out, err := runRootForTest(
		t, server.URL,
		"elite-design", "create", "做一个二手书交易 app", "--project-id", "7",
	)
	if err != nil {
		t.Fatalf("create failed: %v", err)
	}
	if captured["assignee_type"] != "agent" {
		t.Fatalf("assignee_type = %v, want agent", captured["assignee_type"])
	}
	if captured["solution_id"] != "elite-design" {
		t.Fatalf("solution_id = %v, want elite-design", captured["solution_id"])
	}
	if captured["biz_role_id"] != "elite-design-designer" {
		t.Fatalf("biz_role_id = %v, want elite-design-designer", captured["biz_role_id"])
	}
	// 需求原样进描述，不被压缩成标题。
	if captured["description"] != "做一个二手书交易 app" {
		t.Fatalf("description = %v", captured["description"])
	}
	if captured["title"] != "做一个二手书交易 app" {
		t.Fatalf("title = %v", captured["title"])
	}
	// 不再推送右侧面板：输出里不能再有 _meta.ui。
	if strings.Contains(out, "_meta") || strings.Contains(out, "resourceUri") {
		t.Fatalf("create should not push a preview panel anymore: %s", out)
	}
	if !strings.Contains(out, "#12") {
		t.Fatalf("output missing task id: %s", out)
	}
}

func TestEliteDesignCreateCarriesOriginSession(t *testing.T) {
	var captured map[string]any
	server := eliteDesignTaskServer(t, map[string]any{"id": 12, "project_id": 7, "status": "todo"}, &captured)
	defer server.Close()

	t.Setenv("BLADE_SESSION_ID", "origin-sid")
	if _, err := runRootForTest(
		t, server.URL, "elite-design", "create", "做个东西", "--project-id", "7",
	); err != nil {
		t.Fatalf("create failed: %v", err)
	}
	if captured["origin_session_id"] != "origin-sid" {
		t.Fatalf("origin_session_id = %v, want origin-sid", captured["origin_session_id"])
	}
}

func TestEliteDesignTitleFallsBackToFirstLine(t *testing.T) {
	long := strings.Repeat("需", eliteDesignTitleMaxRunes+5)
	cases := []struct{ title, prompt, want string }{
		{"业务名", "随便什么需求", "业务名"},
		{"", "  \n二手书交易\n更多细节", "二手书交易"},
		{"", long, strings.Repeat("需", eliteDesignTitleMaxRunes) + "…"},
		{"", "   ", "专业设计"},
	}
	for _, tc := range cases {
		if got := eliteDesignTitle(tc.title, tc.prompt); got != tc.want {
			t.Fatalf("eliteDesignTitle(%q, %q) = %q, want %q", tc.title, tc.prompt, got, tc.want)
		}
	}
}

func TestEliteDesignShowPrintsStudioUrl(t *testing.T) {
	server := eliteDesignTaskServer(t, map[string]any{
		"id": 12, "project_id": 7, "status": "running",
		"solution_id": "elite-design", "session_id": "design-sid",
	}, nil)
	defer server.Close()

	out, err := runRootForTest(t, server.URL, "elite-design", "show", "12", "--project-id", "7")
	if err != nil {
		t.Fatalf("show failed: %v", err)
	}
	if !strings.Contains(out, "/elite-design/design-sid") {
		t.Fatalf("output missing studio url: %s", out)
	}
	if strings.Contains(out, "resourceUri") {
		t.Fatalf("show should no longer emit _meta.ui: %s", out)
	}
}

func TestEliteDesignCommandsRejectTaskWithoutSession(t *testing.T) {
	server := eliteDesignTaskServer(t, map[string]any{
		"id": 12, "project_id": 7, "status": "todo", "solution_id": "elite-design",
	}, nil)
	defer server.Close()

	for _, args := range [][]string{
		{"elite-design", "show", "12", "--project-id", "7"},
		{"elite-design", "export", "12", "--project-id", "7"},
		{"elite-design", "play-modules", "12", "--project-id", "7"},
	} {
		_, err := runRootForTest(t, server.URL, args...)
		if err == nil {
			t.Fatalf("%v should fail while the task has not started", args)
		}
		if !strings.Contains(err.Error(), "还没开始") {
			t.Fatalf("%v error = %v, want not-started guard", args, err)
		}
	}
}

func TestEliteDesignRejectsForeignTaskId(t *testing.T) {
	// 任务号是整个看板共用的编号空间：不认 solution，show/play-* 会把普通任务会话
	// 带进专业设计工作台，export 还会去下别人的 product-spec。
	server := eliteDesignTaskServer(t, map[string]any{
		"id": 12, "project_id": 7, "status": "review",
		"solution_id": "app-dev", "session_id": "other-sid",
	}, nil)
	defer server.Close()

	for _, args := range [][]string{
		{"elite-design", "show", "12", "--project-id", "7"},
		{"elite-design", "status", "12", "--project-id", "7"},
		{"elite-design", "export", "12", "--project-id", "7"},
		{"elite-design", "play-modules", "12", "--project-id", "7"},
		{"elite-design", "send", "12", "补充内容", "--project-id", "7"},
	} {
		_, err := runRootForTest(t, server.URL, args...)
		if err == nil {
			t.Fatalf("%v should reject a non elite-design task", args)
		}
		if !strings.Contains(err.Error(), "不是专业设计任务") {
			t.Fatalf("%v error = %v, want solution guard", args, err)
		}
	}
}

func TestEliteDesignPlayCommandsPrintPlaybackUrl(t *testing.T) {
	server := eliteDesignTaskServer(t, map[string]any{
		"id": 12, "project_id": 7, "status": "review",
		"solution_id": "elite-design", "session_id": "sid-1",
	}, nil)
	defer server.Close()

	cases := []struct {
		args    []string
		wantURL string
	}{
		{
			[]string{"elite-design", "play-modules", "12", "--project-id", "7"},
			"/elite-design/sid-1?mode=demo&tab=module&play=1&chat=0&controls=0",
		},
		{
			[]string{"elite-design", "play-story", "12", "--project-id", "7"},
			"/elite-design/sid-1?mode=demo&tab=story&play=1&chat=0&controls=0",
		},
		{
			[]string{"elite-design", "play-story", "12", "us-checkout", "--project-id", "7"},
			"/elite-design/sid-1?mode=demo&tab=story&play=1&chat=0&controls=0&stories=us-checkout",
		},
	}
	for _, tc := range cases {
		out, err := runRootForTest(t, server.URL, tc.args...)
		if err != nil {
			t.Fatalf("%v failed: %v", tc.args, err)
		}
		if !strings.Contains(out, tc.wantURL) {
			t.Fatalf("%v output = %q, want %q", tc.args, out, tc.wantURL)
		}
	}
}

func TestEliteDesignStatusReportsTaskProgress(t *testing.T) {
	// 就绪要卡片和会话两个都对：
	//   - 卡片状态不区分成败，run 失败、被停也会落到 review，所以只认 runtime_state=success；
	//   - 交付之后用户还能在工作台里继续改，那些轮次不产生新 run，卡片一直停在
	//     success，只看卡片会在改到一半时报"已就绪"。
	cases := []struct {
		name          string
		status        string
		runtimeState  string
		errMsg        string
		sessionStatus string
		want          string
	}{
		{"排队中", "todo", "queued", "", "created", "设计中"},
		{"生成中", "running", "running", "", "running", "设计中"},
		{"交付", "review", "success", "", "completed", "已就绪"},
		{"交付后又在工作台里改", "review", "success", "", "running", "设计中"},
		// 追加轮次停在这几种终态时卡片仍是 success，但原型可能只改了一半。
		{"追加轮次在等用户回答", "review", "success", "", "waiting_for_input", "没有成功交付"},
		{"追加轮次失败", "review", "success", "", "failed", "没有成功交付"},
		{"追加轮次被打断", "review", "success", "", "interrupted", "没有成功交付"},
		{"失败但卡片也是 review", "review", "error", "生成原型失败", "failed", "没有成功交付"},
		{"被停但卡片也是 review", "review", "interrupted", "", "completed", "没有成功交付"},
		{"没有运行记录时退回卡片状态", "running", "", "", "completed", "设计中"},
	}
	for _, tc := range cases {
		task := map[string]any{
			"id": 12, "project_id": 7, "status": tc.status,
			"solution_id": "elite-design", "session_id": "sid-9",
		}
		if tc.runtimeState != "" {
			task["runtime_state"] = tc.runtimeState
		}
		if tc.errMsg != "" {
			task["runtime_err_msg"] = tc.errMsg
		}
		sessionStatus := tc.sessionStatus
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/agent-board/projects/7/board-tasks/12":
				writeJSON(t, w, task)
			case "/api/sessions/sid-9":
				writeJSON(t, w, map[string]any{"id": "sid-9", "status": sessionStatus})
			default:
				http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
			}
		}))
		out, err := runRootForTest(t, server.URL, "elite-design", "status", "12", "--project-id", "7")
		server.Close()
		if err != nil {
			t.Fatalf("status(%s) failed: %v", tc.name, err)
		}
		if !strings.Contains(out, tc.want) {
			t.Fatalf("status(%s) output = %q, want %q", tc.name, out, tc.want)
		}
		if tc.errMsg != "" && !strings.Contains(out, tc.errMsg) {
			t.Fatalf("status(%s) output should surface the error: %q", tc.name, out)
		}
	}
}

func TestEliteDesignExportDownloadsPrototypeZip(t *testing.T) {
	payload := []byte("PK\x03\x04 fake-prototype-zip")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/agent-board/projects/7/board-tasks/12":
			writeJSON(t, w, map[string]any{
				"id": 12, "project_id": 7, "status": "review",
				"solution_id": "elite-design", "session_id": "sid-1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/sessions/sid-1/download-dir/product-spec":
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(payload)
		default:
			http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
		}
	}))
	defer server.Close()

	out := filepath.Join(t.TempDir(), "proto.zip")
	stdout, err := runRootForTest(
		t, server.URL, "elite-design", "export", "12", "--project-id", "7", "--out", out,
	)
	if err != nil {
		t.Fatalf("export failed: %v", err)
	}
	if !strings.Contains(stdout, "proto.zip") {
		t.Fatalf("output missing exported path: %s", stdout)
	}
	got, readErr := os.ReadFile(out)
	if readErr != nil {
		t.Fatalf("read exported zip: %v", readErr)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("exported content mismatch: %q", got)
	}
}

func TestEliteDesignSendUsesTaskSession(t *testing.T) {
	var requestedPaths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestedPaths = append(requestedPaths, r.URL.Path)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/agent-board/projects/7/board-tasks/12":
			writeJSON(t, w, map[string]any{
				"id": 12, "project_id": 7, "status": "review",
				"solution_id": "elite-design", "session_id": "design-sid",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/sessions/design-sid":
			writeJSON(t, w, map[string]any{"id": "design-sid", "status": "running"})
		default:
			http.Error(w, "unexpected "+r.URL.Path, http.StatusNotFound)
		}
	}))
	defer server.Close()

	_, err := runRootForTest(
		t, server.URL,
		"elite-design", "send", "12", "把首页改成企业采购", "--project-id", "7",
	)
	if err == nil {
		t.Fatal("send should stop when the target design session is already running")
	}
	if !strings.Contains(err.Error(), "already has a running chat") {
		t.Fatalf("error = %v, want running-session guard", err)
	}
	// 任务号先换成会话号，再落到会话上——这是本命令族对外只暴露任务号的关键一步。
	if len(requestedPaths) < 2 || requestedPaths[1] != "/api/sessions/design-sid" {
		t.Fatalf("requested paths = %v", requestedPaths)
	}
}

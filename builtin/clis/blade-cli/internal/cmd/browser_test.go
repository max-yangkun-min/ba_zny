package cmd

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

func TestBrowserHelpExplainsGenericArgumentRules(t *testing.T) {
	var output bytes.Buffer
	root := NewRoot()
	root.SetOut(&output)
	root.SetErr(&output)
	root.SetArgs([]string{"browser", "--help"})

	if err := root.Execute(); err != nil {
		t.Fatalf("browser help: %v", err)
	}
	help := output.String()
	for _, want := range []string{
		"首次使用子命令前先运行 blade browser <command> --help",
		"例如 ref_12，不能简写为 12",
		`blade browser fill --ref ref_12 --text "示例内容"`,
	} {
		if !strings.Contains(help, want) {
			t.Fatalf("browser help missing %q: %q", want, help)
		}
	}
}

func browserServer(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func runBrowserForTest(t *testing.T, apiURL string, args ...string) (string, error) {
	t.Helper()
	t.Setenv(envSessionID, "sess-1")
	return runRootForTest(t, apiURL, args...)
}

func TestBrowserStatusOffline(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/status" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if got := r.URL.Query().Get("session_id"); got != "sess-1" {
			t.Fatalf("session_id = %q", got)
		}
		writeJSON(t, w, map[string]any{"online": false, "clients": []any{}, "bound_tab": nil})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "未连接") || !strings.Contains(out, "API key") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserStatusBound(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"online":    true,
			"clients":   []map[string]any{{"client_id": "ext-1", "connected_at": "2026-06-12T00:00:00Z"}},
			"bound_tab": map[string]any{"tab_id": 7, "client_id": "ext-1"},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "status")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "已连接") || !strings.Contains(out, "tab 7") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserOpenSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/browser/status" {
			writeJSON(t, w, map[string]any{"online": true, "clients": []any{}})
			return
		}
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"tab_id": 42}})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "open", "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "open" || got.SessionID != "sess-1" || got.Args["url"] != "https://example.com" {
		t.Fatalf("request = %#v", got)
	}
	if !strings.Contains(out, "已打开") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserOpenReusesAlreadyBoundSameURL(t *testing.T) {
	commandReached := false
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/browser/status" {
			writeJSON(t, w, map[string]any{
				"online":  true,
				"clients": []any{},
				"bound_tab": map[string]any{
					"tab_id": 7,
					"url":    "https://example.com/",
					"title":  "Example",
				},
			})
			return
		}
		if r.URL.Path == "/api/browser/command" {
			commandReached = true
		}
		t.Fatalf("unexpected path: %s", r.URL.Path)
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "open", "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	if commandReached {
		t.Fatal("open command should not be sent for already bound same URL")
	}
	if !strings.Contains(out, "未重新打开") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserOpenNewForcesCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"tab_id": 42}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "open", "--new", "https://example.com")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "open" || got.Args["url"] != "https://example.com" {
		t.Fatalf("request = %#v", got)
	}
}

func TestBrowserReadRendersPageContent(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok":   true,
			"data": map[string]any{"pageContent": "button \"提交\" [ref_3]"},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "ref_3") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserReadRendersStructuredSummary(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"title":       "Blade Agent",
				"url":         "http://localhost:5927/skill-creator/sess-1",
				"pageContent": "[ref_1] button 确认发布",
				"summary": map[string]any{
					"interactive_count": 18,
					"has_dialog":        true,
					"has_iframe":        false,
					"active_region":     "发布技能",
					"focused_editable": map[string]any{
						"label": "简历正文",
						"role":  "textbox",
					},
					"has_content_above": true,
					"has_content_below": true,
					"page_busy":         true,
					"input_ready":       true,
					"latest_question":   "你希望生成的简历是什么样的视觉风格？",
					"visible_options":   []string{"简洁商务风", "现代设计风"},
				},
				"truncated": true,
				"hint":      "页面有弹窗，优先操作弹窗内元素。",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"页面：Blade Agent", "地址：http://localhost:5927", "可交互元素 18 个", "检测到弹窗", "当前输入焦点：简历正文", "页面上方还有内容", "页面下方还有内容", "页面有生成/处理中信号", "页面可输入或可选择", "最近问题：你希望生成的简历是什么样的视觉风格？", "可见选项：简洁商务风 / 现代设计风", "ref_1", "页面内容已截断", "优先操作弹窗"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserReadRendersControlPopupSummary(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"pageContent": "textbox \"Start date\" [ref_3]",
				"summary": map[string]any{
					"interactive_count": 4,
					"has_control_popup": true,
					"active_popup_type": "date_picker",
				},
				"hint": "检测到日期选择面板；可直接 fill 开始日期/结束日期，或继续操作面板。",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"可交互元素 4 个", "检测到日期选择面板", "可直接 fill"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserReadRendersOverlaySummaryAsPrimaryHint(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"pageContent": strings.Join([]string{
					`overlay_summary 1: kind="menu" [ref_201] label="新建" rect="311,137,344x491"`,
					` item 1: [ref_202] label="文档" role="menuitem" rect="328,193,312x40"`,
				}, "\n"),
				"summary": map[string]any{
					"interactive_count":   4,
					"overlay_count":       1,
					"active_overlay_kind": "menu",
				},
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"检测到当前浮层：menu", "overlay_summary 1", "文档", "浮层 ref 仅对当前页面状态有效"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserReadSendsScopeArgs(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok":   true,
			"data": map[string]any{"pageContent": "textbox \"姓名\" [ref_3]"},
		})
	})

	_, err := runBrowserForTest(
		t,
		server.URL,
		"browser",
		"read",
		"--filter",
		"all",
		"--max-chars",
		"30000",
		"--ref",
		"frame_18:ref_3",
	)
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "read" {
		t.Fatalf("action = %q", got.Action)
	}
	if got.Args["filter"] != "all" || got.Args["maxChars"] != float64(30000) {
		t.Fatalf("args = %#v", got.Args)
	}
	if got.Args["description"] != "读取页面" {
		t.Fatalf("description args = %#v", got.Args)
	}
	if got.Args["frameId"] != float64(18) || got.Args["refId"] != "ref_3" {
		t.Fatalf("scope args = %#v", got.Args)
	}
}

func TestBrowserReadRejectsInvalidIframe(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "read", "--iframe", "18")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserReadUsesToolDescriptionEnv(t *testing.T) {
	t.Setenv("BLADE_TOOL_DESCRIPTION", "读取客户列表")
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"pageContent": ""}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "read")
	if err != nil {
		t.Fatal(err)
	}
	if got.Args["description"] != "读取客户列表" {
		t.Fatalf("description args = %#v", got.Args)
	}
}

func TestBrowserClickRequiresRefOrXY(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click")
	if err == nil {
		t.Fatal("expected error")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserClickSendsDescription(t *testing.T) {
	t.Setenv("BLADE_TOOL_DESCRIPTION", "环境变量描述")
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--ref", "ref_9", "--description", "点击客户")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "click" || got.Args["description"] != "点击客户" {
		t.Fatalf("request = %#v", got)
	}
}

func TestBrowserClickRendersCoordinateHit(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"hit": map[string]any{
					"tag":  "button",
					"text": "知识库",
					"role": "button",
					"rect": "8,179,280x36",
				},
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "click", "--x", "280", "--y", "180", "--expect-text", "知识库")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"已点击", "命中元素：button \"知识库\"", "8,179,280x36"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserClickRejectsCoordinateWithoutExpectedText(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--x", "288", "--y", "308")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
	if !strings.Contains(err.Error(), "--expect-text") || !strings.Contains(err.Error(), "--allow-unknown-target") {
		t.Fatalf("error should mention coordinate guard flags, got %v", err)
	}
}

func TestBrowserClickSendsExpectedTextForCoordinateGuard(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--x", "60", "--y", "580", "--expect-text", "工作周报")
	if err != nil {
		t.Fatal(err)
	}
	if got.Args["expected_text"] != "工作周报" {
		t.Fatalf("expected_text args = %#v", got.Args)
	}
}

func TestBrowserClickConvertsExplicitScreenshotCoordinatesUsingDisplayedSize(t *testing.T) {
	chdirForTest(t, t.TempDir())
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	var clicked browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		switch got.Action {
		case "screenshot":
			// 扩展已把最长边压到 ≤1280：viewport 1411x937 → displayed 1280x850。
			writeJSON(t, w, map[string]any{
				"ok": true,
				"data": map[string]any{
					"image":             payload,
					"format":            "png",
					"screenshot_width":  1411,
					"screenshot_height": 937,
					"displayed_width":   1280,
					"displayed_height":  850,
					"viewport_width":    1411,
					"viewport_height":   937,
				},
			})
		case "click":
			clicked = got
			writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
		default:
			t.Fatalf("unexpected action %s", got.Action)
		}
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", filepath.Join(t.TempDir(), "shot.png"))
	if err != nil {
		t.Fatal(err)
	}
	// 从 displayed(1280x850) 图上读出的坐标，显式声明截图来源后换算到 viewport。
	_, err = runBrowserForTest(t, server.URL, "browser", "click", "--x", "370", "--y", "820", "--screenshot-coordinates", "--expect-text", "Are you a robot?")
	if err != nil {
		t.Fatal(err)
	}
	// viewport_x = 370 × 1411/1280 = 408；viewport_y = 820 × 937/850 = 904。
	if clicked.Args["x"] != float64(408) || clicked.Args["y"] != float64(904) {
		t.Fatalf("converted screenshot click args = %#v", clicked.Args)
	}
}

func TestBrowserClickAutoConvertIgnoresDevicePixelRatio(t *testing.T) {
	chdirForTest(t, t.TempDir())
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	var clicked browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		switch got.Action {
		case "screenshot":
			// DPR=2：物理 2822x1762，但 displayed 与 viewport 决定换算，DPR 不进最终坐标。
			writeJSON(t, w, map[string]any{
				"ok": true,
				"data": map[string]any{
					"image":              payload,
					"format":             "png",
					"screenshot_width":   2822,
					"screenshot_height":  1762,
					"displayed_width":    1280,
					"displayed_height":   799,
					"viewport_width":     1411,
					"viewport_height":    881,
					"device_pixel_ratio": 2,
				},
			})
		case "click":
			clicked = got
			writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
		default:
			t.Fatalf("unexpected action %s", got.Action)
		}
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", filepath.Join(t.TempDir(), "shot.png"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "click", "--x", "640", "--y", "400", "--screenshot-coordinates", "--expect-text", "登录")
	if err != nil {
		t.Fatal(err)
	}
	// viewport_x = 640 × 1411/1280 = 706；viewport_y = 400 × 881/799 = 441。物理 2822 不参与。
	if clicked.Args["x"] != float64(706) || clicked.Args["y"] != float64(441) {
		t.Fatalf("DPR-independent click args = %#v", clicked.Args)
	}
}

func TestBrowserClickErrorsWhenScreenshotMetadataMissingDisplayed(t *testing.T) {
	chdirForTest(t, t.TempDir())
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		switch got.Action {
		case "screenshot":
			// 旧截图元数据无 displayed 字段。
			writeJSON(t, w, map[string]any{
				"ok": true,
				"data": map[string]any{
					"image":             payload,
					"format":            "png",
					"screenshot_width":  1411,
					"screenshot_height": 937,
					"viewport_width":    1411,
					"viewport_height":   937,
				},
			})
		case "click":
			t.Fatal("click command should not be sent")
		default:
			t.Fatalf("unexpected action %s", got.Action)
		}
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", filepath.Join(t.TempDir(), "shot.png"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "click", "--x", "288", "--y", "308", "--screenshot-coordinates", "--expect-text", "Are you a robot?")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
	if !strings.Contains(err.Error(), "displayed_width") {
		t.Fatalf("error missing re-screenshot hint: %v", err)
	}
}

func TestBrowserClickTreatsBareCoordinatesAsViewportWithoutScreenshot(t *testing.T) {
	chdirForTest(t, t.TempDir())
	var clicked browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		clicked = got
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
	})

	// 无最近截图元数据：--x/--y 视为 viewport 坐标（read 输出的 rect/point 场景），原样透传。
	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--x", "120", "--y", "240", "--expect-text", "登录")
	if err != nil {
		t.Fatal(err)
	}
	if clicked.Args["x"] != float64(120) || clicked.Args["y"] != float64(240) {
		t.Fatalf("passthrough click args = %#v", clicked.Args)
	}
}

func TestBrowserClickKeepsBareViewportCoordinatesAfterScreenshot(t *testing.T) {
	chdirForTest(t, t.TempDir())
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	var clicked browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		switch got.Action {
		case "screenshot":
			writeJSON(t, w, map[string]any{
				"ok": true,
				"data": map[string]any{
					"image":             payload,
					"format":            "png",
					"screenshot_width":  1920,
					"screenshot_height": 1080,
					"displayed_width":   1280,
					"displayed_height":  720,
					"viewport_width":    1920,
					"viewport_height":   1080,
				},
			})
		case "click":
			clicked = got
			writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
		default:
			t.Fatalf("unexpected action %s", got.Action)
		}
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", filepath.Join(t.TempDir(), "shot.png"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(
		t,
		server.URL,
		"browser",
		"click",
		"--x",
		"960",
		"--y",
		"540",
		"--expect-text",
		"Are you a robot?",
	)
	if err != nil {
		t.Fatal(err)
	}
	if clicked.Args["x"] != float64(960) || clicked.Args["y"] != float64(540) {
		t.Fatalf("click args = %#v", clicked.Args)
	}
	if clicked.Args["expected_text"] != "Are you a robot?" {
		t.Fatalf("expected text args = %#v", clicked.Args)
	}
}

func TestBrowserClickConvertsScaledImageCoordinatesUsingLastScreenshot(t *testing.T) {
	chdirForTest(t, t.TempDir())
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	var clicked browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		switch got.Action {
		case "screenshot":
			writeJSON(t, w, map[string]any{
				"ok": true,
				"data": map[string]any{
					"image":             payload,
					"format":            "png",
					"screenshot_width":  1411,
					"screenshot_height": 937,
					"viewport_width":    1411,
					"viewport_height":   937,
				},
			})
		case "click":
			clicked = got
			writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
		default:
			t.Fatalf("unexpected action %s", got.Action)
		}
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", filepath.Join(t.TempDir(), "shot.png"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(
		t,
		server.URL,
		"browser",
		"click",
		"--x",
		"370",
		"--y",
		"820",
		"--from-image-width",
		"1280",
		"--from-image-height",
		"850",
		"--expect-text",
		"Are you a robot?",
	)
	if err != nil {
		t.Fatal(err)
	}
	if clicked.Args["x"] != float64(408) || clicked.Args["y"] != float64(904) {
		t.Fatalf("converted click args = %#v", clicked.Args)
	}
}

func TestBrowserDragSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
	})

	out, err := runBrowserForTest(
		t,
		server.URL,
		"browser",
		"drag",
		"--from-x",
		"120",
		"--from-y",
		"200",
		"--to-x",
		"340",
		"--to-y",
		"260",
		"--steps",
		"12",
		"--duration-ms",
		"500",
		"--description",
		"拖动审批步骤",
	)
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "drag" || got.SessionID != "sess-1" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["from_x"] != float64(120) || got.Args["from_y"] != float64(200) || got.Args["to_x"] != float64(340) || got.Args["to_y"] != float64(260) {
		t.Fatalf("coordinate args = %#v", got.Args)
	}
	if got.Args["description"] != "拖动审批步骤" {
		t.Fatalf("args = %#v", got.Args)
	}
	if got.Args["steps"] != float64(12) || got.Args["duration_ms"] != float64(500) {
		t.Fatalf("numeric args = %#v", got.Args)
	}
	if !strings.Contains(out, "已发送拖拽事件") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserDragRejectsRefFlags(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "drag", "--item-ref", "ref_10", "--before-ref", "ref_20")
	if err == nil {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserDragDefaultDescription(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{"success": true}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "drag", "--from-x", "1", "--from-y", "2", "--to-x", "3", "--to-y", "4")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "drag" || got.Args["from_x"] != float64(1) || got.Args["to_y"] != float64(4) {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["description"] != "拖动页面元素" {
		t.Fatalf("description args = %#v", got.Args)
	}
}

func TestBrowserDragRequiresFromAndTo(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "drag", "--from-x", "10", "--from-y", "20")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserIntentSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "intent", "截图查看当前页面")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "intent" || got.Args["text"] != "截图查看当前页面" {
		t.Fatalf("request = %#v", got)
	}
}

func TestBrowserIntentClearSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "intent", "--clear")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "intent" || got.Args["clear"] != true {
		t.Fatalf("request = %#v", got)
	}
}

func TestBrowserSelectSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"selected": "每天",
				"value":    "daily",
				"method":   "native_select",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "select", "--ref", "ref_12", "--option", "每天", "--description", "选择每天")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "select" || got.SessionID != "sess-1" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["ref"] != "ref_12" || got.Args["option"] != "每天" || got.Args["description"] != "选择每天" {
		t.Fatalf("args = %#v", got.Args)
	}
	if !strings.Contains(out, "已选择：每天") || !strings.Contains(out, "native_select") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserSelectRequiresRef(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "select", "--option", "每天")
	if err == nil {
		t.Fatal("expected error")
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserSelectRequiresExactlyOneMatcher(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "select", "--ref", "ref_1", "--option", "每天", "--value", "daily")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "只能提供") {
		t.Fatalf("error = %v", err)
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserToolErrorMapsToInputError(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{"ok": false, "error": "Element ref_9 not found"})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--ref", "ref_9")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "ref_9") {
		t.Fatalf("error = %v", err)
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserSelectOptionNotFoundAddsRecoveryHint(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok":    false,
			"code":  "option_not_found",
			"error": "找不到选项：每天；可用选项：每周、每月",
		})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "select", "--ref", "ref_9", "--option", "每天")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "重新 read 查看可用选项") {
		t.Fatalf("error = %v", err)
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserFillSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"filled_text_preview": "张三",
				"method":              "value_fill",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "fill", "--ref", "ref_12", "--text", "张三", "--description", "填写姓名")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "fill" || got.SessionID != "sess-1" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["ref"] != "ref_12" || got.Args["text"] != "张三" || got.Args["append"] != false || got.Args["description"] != "填写姓名" {
		t.Fatalf("args = %#v", got.Args)
	}
	if !strings.Contains(out, "已填写：张三") || !strings.Contains(out, "value_fill") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserFillRequiresRefAndText(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "fill", "--text", "张三")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected ref input error, got %v", err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "fill", "--ref", "ref_1")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected text input error, got %v", err)
	}
}

func TestBrowserClearSendsEmptyFillCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"current_text": "",
				"method":       "value_fill",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "clear", "--ref", "ref_12", "--description", "清空姓名")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "fill" || got.SessionID != "sess-1" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["ref"] != "ref_12" || got.Args["text"] != "" || got.Args["description"] != "清空姓名" {
		t.Fatalf("args = %#v", got.Args)
	}
	if !strings.Contains(out, "已清空") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserUploadSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"uploaded": []map[string]any{{"name": "sample.txt", "size": 4}},
			},
		})
	})

	dir := t.TempDir()
	path := filepath.Join(dir, "sample.txt")
	if err := os.WriteFile(path, []byte("test"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := runBrowserForTest(t, server.URL, "browser", "upload", "--ref", "ref_9", "--path", path, "--description", "上传附件")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "upload" || got.SessionID != "sess-1" || got.Args["ref_id"] != "ref_9" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["path"] != path || got.Args["description"] != "上传附件" {
		t.Fatalf("path should be forwarded unchanged, got %#v", got.Args["path"])
	}
	if !strings.Contains(out, "sample.txt") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserUploadRejectsGlobPath(t *testing.T) {
	_, err := runBrowserForTest(t, "http://127.0.0.1:1", "browser", "upload", "--ref", "ref_9", "--path", "*.txt")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserUploadForwardsHostPathWithoutStat(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{}})
	})

	hostPath := `C:\work\blade agent\1.txt`
	_, err := runBrowserForTest(t, server.URL, "browser", "upload", "--ref", "ref_9", "--path", hostPath)
	if err != nil {
		t.Fatal(err)
	}
	if got.Args["path"] != hostPath {
		t.Fatalf("path should be forwarded unchanged, got %#v", got.Args["path"])
	}
}

func TestBrowserChooseSendsCommand(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"selected": "现代设计风",
				"method":   "button_choice",
			},
		})
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "choose", "--ref", "ref_20", "--option", "现代设计风", "--description", "选择现代设计风")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "choose" || got.SessionID != "sess-1" {
		t.Fatalf("request = %#v", got)
	}
	if got.Args["ref"] != "ref_20" || got.Args["option"] != "现代设计风" || got.Args["description"] != "选择现代设计风" {
		t.Fatalf("args = %#v", got.Args)
	}
	if !strings.Contains(out, "已选择：现代设计风") || !strings.Contains(out, "button_choice") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserChooseRequiresRefOrOption(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("should not reach server")
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "choose")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserTypeKeyScrollAndWaitDescriptions(t *testing.T) {
	actions := []browserCommandRequest{}
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		var got browserCommandRequest
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		actions = append(actions, got)
		writeJSON(t, w, map[string]any{"ok": true, "data": map[string]any{}})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "type", "--ref", "ref_1", "--text", "abc", "--description", "输入 abc")
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "key", "Enter", "--description", "按 Enter")
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "scroll", "--ref", "ref_2", "--description", "滚动到目标")
	if err != nil {
		t.Fatal(err)
	}
	_, err = runBrowserForTest(t, server.URL, "browser", "wait", "0.1", "--description", "等待页面稳定")
	if err != nil {
		t.Fatal(err)
	}

	wants := []struct {
		action string
		desc   string
	}{
		{"type", "输入 abc"},
		{"key", "按 Enter"},
		{"scroll", "滚动到目标"},
		{"intent", "等待页面稳定"},
	}
	if len(actions) != len(wants) {
		t.Fatalf("actions = %#v", actions)
	}
	for index, want := range wants {
		if actions[index].Action != want.action {
			t.Fatalf("action[%d] = %#v, want %s", index, actions[index], want.action)
		}
		key := "description"
		if want.action == "intent" {
			key = "text"
		}
		if actions[index].Args[key] != want.desc {
			t.Fatalf("args[%d] = %#v", index, actions[index].Args)
		}
	}
}

func TestBrowserToolErrorWithCodeAddsRecoveryHint(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok":    false,
			"code":  "stopped_by_user",
			"error": "用户已停止智能体对该页面的控制。",
		})
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "click", "--ref", "ref_9")
	if err == nil {
		t.Fatal("expected error")
	}
	if !strings.Contains(err.Error(), "停止重试") {
		t.Fatalf("error = %v", err)
	}
	if ExitCodeFor(err) != 2 {
		t.Fatalf("exit code = %d, want 2", ExitCodeFor(err))
	}
}

func TestBrowserOfflineMapsToServerError(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"detail": {"code": "extension_offline", "message": "插件未连接"}}`))
	})

	_, err := runBrowserForTest(t, server.URL, "browser", "navigate", "https://example.com")
	if err == nil {
		t.Fatal("expected error")
	}
	typed := client.AsTypedError(err)
	if typed == nil || ExitCodeFor(err) != 5 {
		t.Fatalf("exit code = %d, want 5 (err=%v)", ExitCodeFor(err), err)
	}
	if !strings.Contains(err.Error(), "请用户连接 Blade 浏览器插件") {
		t.Fatalf("error should include browser recovery hint, got %v", err)
	}
}

func TestBrowserScreenshotWritesFile(t *testing.T) {
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok":   true,
			"data": map[string]any{"image": payload, "format": "png"},
		})
	})

	dir := t.TempDir()
	outPath := filepath.Join(dir, "shot.png")
	out, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", outPath, "--include-control-ui", "--description", "截图查看页面")
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "screenshot" || got.Args["include_control_ui"] != true || got.Args["description"] != "截图查看页面" {
		t.Fatalf("request = %#v", got)
	}
	if !strings.Contains(out, outPath) {
		t.Fatalf("unexpected output:\n%s", out)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "fake-png-bytes" {
		t.Fatalf("file content = %q", raw)
	}
}

func TestBrowserScreenshotRendersCoordinateMetadata(t *testing.T) {
	payload := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"image":              payload,
				"format":             "png",
				"screenshot_width":   2822,
				"screenshot_height":  1762,
				"displayed_width":    1280,
				"displayed_height":   799,
				"viewport_width":     1411,
				"viewport_height":    881,
				"device_pixel_ratio": 2,
				"coordinate_space":   "viewport_css_pixel",
			},
		})
	})

	outPath := filepath.Join(t.TempDir(), "shot.png")
	out, err := runBrowserForTest(t, server.URL, "browser", "screenshot", "-o", outPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"--screenshot-coordinates",
		"本次图片显示尺寸：1280x799（与 Read 看到的一致）；viewport：1411x881",
		"优先用 read → click --ref",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
}

func TestBrowserWaitRejectsNonPositive(t *testing.T) {
	_, err := runBrowserForTest(t, "http://127.0.0.1:1", "browser", "wait", "abc")
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

func TestBrowserWaitIgnoresIntentUpdateFailure(t *testing.T) {
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"detail": {"code": "extension_offline", "message": "插件未连接"}}`))
	})

	out, err := runBrowserForTest(t, server.URL, "browser", "wait", "0.1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "已等待 0.1 秒") {
		t.Fatalf("unexpected output:\n%s", out)
	}
}

func TestBrowserEvaluateForwardsScriptAndFormatsResult(t *testing.T) {
	var got browserCommandRequest
	server := browserServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/browser/command" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, map[string]any{
			"ok": true,
			"data": map[string]any{
				"result":      []any{"第一行", "第二行"},
				"result_type": "object",
			},
		})
	})

	script := `return [...document.querySelectorAll("tr")].map(row => row.innerText)`
	out, err := runBrowserForTest(t, server.URL, "browser", "evaluate", script)
	if err != nil {
		t.Fatal(err)
	}
	if got.Action != "evaluate" || got.Args["script"] != script {
		t.Fatalf("unexpected request: %#v", got)
	}
	if !strings.Contains(out, "第一行") || !strings.Contains(out, "第二行") {
		t.Fatalf("unexpected output: %q", out)
	}
}

func TestBrowserEvaluateRequiresExactlyOneScript(t *testing.T) {
	_, err := runBrowserForTest(t, "http://127.0.0.1:1", "browser", "evaluate")
	if err == nil {
		t.Fatal("expected missing script error")
	}
}

func TestBrowserMissingSessionID(t *testing.T) {
	t.Setenv("BLADE_API_URL", "http://127.0.0.1:1")
	t.Setenv("BLADE_API_TOKEN", "test-token")
	t.Setenv(envSessionID, "")
	flagJSON = false
	flagJQ = ""
	flagAPIURL = ""
	flagAPITok = ""
	root := NewRoot()
	root.SetArgs([]string{"browser", "read"})
	err := root.Execute()
	if err == nil || ExitCodeFor(err) != 2 {
		t.Fatalf("expected input error, got %v", err)
	}
}

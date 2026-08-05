package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestProjectCreateUsesCurrentSessionAndReportsWorkspaceChange(t *testing.T) {
	var gotBody map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent-board/projects/from-session" {
			t.Fatalf("request = %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Fatal(err)
		}
		writeJSON(t, w, createdProject{
			ID:            8,
			Name:          "invoice-helper",
			WorkspacePath: "/root/projects/invoice-helper",
			FilesCopied:   3,
		})
	}))
	defer server.Close()

	t.Setenv(envSessionID, "session-1")
	out, err := runRootForTest(
		t,
		server.URL,
		"project",
		"create",
		"/root/projects/invoice-helper",
		"--name",
		"发票助手",
	)
	if err != nil {
		t.Fatal(err)
	}
	if gotBody["session_id"] != "session-1" ||
		gotBody["path"] != "/root/projects/invoice-helper" ||
		gotBody["name"] != "发票助手" {
		t.Fatalf("body = %#v", gotBody)
	}
	if !strings.Contains(out, "当前工作目录已切换为：/root/projects/invoice-helper") ||
		!strings.Contains(out, "已复制 3 个文件") {
		t.Fatalf("output = %s", out)
	}
}

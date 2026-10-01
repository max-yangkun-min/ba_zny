package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestTCPPlanningWriteCreatesAndReplacesRegularPlan(t *testing.T) {
	for _, test := range []struct {
		name        string
		relative    bool
		symlinkRoot bool
	}{
		{"absolute", false, false},
		{"relative", true, false},
		{"absolute_symlink_root", false, true},
		{"relative_symlink_root", true, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			if test.symlinkRoot && runtime.GOOS == "windows" {
				t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolver")
			}
			s, conn, reader := tcpPair(t)
			root := filepath.Join(s.workspace, "project")
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			plan := filepath.Join(root, "PLAN.yaml")
			if test.symlinkRoot {
				alias := filepath.Join(s.workspace, "project-alias")
				if err := os.Symlink(root, alias); err != nil {
					t.Fatal(err)
				}
				root = alias
			}
			requestPath := filepath.Join(root, "PLAN.yaml")
			if test.relative {
				requestPath = "PLAN.yaml"
			}
			for _, step := range []struct {
				id      string
				content string
			}{
				{"create", "title: First plan\nobjective: Ship safely\nsteps:\n- label: Prepare\n"},
				{"replace", "title: Updated plan\nobjective: Ship safely\nsteps:\n- label: Verify\n"},
			} {
				sendTCP(t, conn, step.id, "sandbox-secret", "write_file", writeFileParams{
					Path: requestPath, Root: root, AgentAccess: false,
					ContentBase64: base64.StdEncoding.EncodeToString([]byte(step.content)),
				})
				frame := readTCP(t, conn, reader)
				if frame.ID != step.id || frame.Type != "result" || frame.OK == nil || !*frame.OK {
					t.Fatalf("confined %s failed: %+v", step.id, frame)
				}
				result, ok := frame.Result.(map[string]any)
				if !ok || result["written"] != true {
					t.Fatalf("confined %s did not report a write: %+v", step.id, frame)
				}
				content, err := os.ReadFile(plan)
				if err != nil || string(content) != step.content {
					t.Fatalf("confined %s content=%q err=%v", step.id, content, err)
				}
			}
		})
	}
}

func TestTCPPlanningWriteRejectsPlanSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolver")
	}
	for _, test := range []struct {
		name      string
		relative  bool
		inside    bool
		operation string
	}{
		{"absolute_outside_write", false, false, "write"},
		{"relative_outside_write", true, false, "write"},
		{"absolute_outside_edit", false, false, "edit_candidate"},
		{"relative_outside_edit", true, false, "edit_candidate"},
		{"absolute_inside_write", false, true, "write"},
		{"relative_inside_write", true, true, "write"},
		{"absolute_inside_edit", false, true, "edit_candidate"},
		{"relative_inside_edit", true, true, "edit_candidate"},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, conn, reader := tcpPair(t)
			plan := filepath.Join(s.workspace, "PLAN.yaml")
			target := filepath.Join(t.TempDir(), "target-plan.yaml")
			if test.inside {
				target = filepath.Join(s.workspace, "target-plan.yaml")
			}
			original := "title: Existing plan\nobjective: Keep unchanged\nsteps:\n- label: Prepare\n"
			if err := os.WriteFile(target, []byte(original), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, plan); err != nil {
				t.Fatal(err)
			}
			candidate := "title: New plan\nobjective: Ship safely\nsteps:\n- label: Verify\n"
			if test.operation == "edit_candidate" {
				// Edit reads through the ordinary agent API before submitting its
				// complete replacement through the confined planning write API.
				sendTCP(t, conn, "read", "sandbox-secret", "read_file", readFileParams{
					Path: plan, AgentAccess: true,
				})
				frame := readTCP(t, conn, reader)
				if frame.ID != "read" || frame.Type != "result" || frame.OK == nil || !*frame.OK {
					t.Fatalf("agent read failed: %+v", frame)
				}
				raw, err := json.Marshal(frame.Result)
				if err != nil {
					t.Fatal(err)
				}
				var result struct {
					ContentBase64 string `json:"content_base64"`
				}
				if err := json.Unmarshal(raw, &result); err != nil {
					t.Fatal(err)
				}
				content, err := base64.StdEncoding.DecodeString(result.ContentBase64)
				if err != nil || string(content) != original {
					t.Fatalf("agent read content=%q err=%v", content, err)
				}
				candidate = strings.Replace(string(content), "Keep unchanged", "Changed by edit", 1)
			}
			requestPath := plan
			if test.relative {
				requestPath = "PLAN.yaml"
			}
			sendTCP(t, conn, test.operation, "sandbox-secret", "write_file", writeFileParams{
				Path: requestPath, Root: s.workspace, AgentAccess: false,
				ContentBase64: base64.StdEncoding.EncodeToString([]byte(candidate)),
			})
			frame := readTCP(t, conn, reader)
			if frame.ID != test.operation || frame.Type != "result" || frame.OK == nil || *frame.OK ||
				!strings.Contains(frame.Error, "refusing to write through symlink") {
				t.Fatalf("confined %s did not reject the plan symlink: %+v", test.operation, frame)
			}
			content, err := os.ReadFile(target)
			if err != nil || string(content) != original {
				t.Fatalf("confined %s changed symlink target: content=%q err=%v", test.operation, content, err)
			}
			if got, err := os.Readlink(plan); err != nil || got != target {
				t.Fatalf("confined %s replaced plan symlink: target=%q err=%v", test.operation, got, err)
			}
		})
	}
}

func TestTCPPlanningWriteConfinesParentSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolver")
	}
	for _, location := range []string{"inside", "outside"} {
		t.Run(location, func(t *testing.T) {
			s, conn, reader := tcpPair(t)
			targetDir := t.TempDir()
			if location == "inside" {
				targetDir = filepath.Join(s.workspace, "plans")
				if err := os.Mkdir(targetDir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			target := filepath.Join(targetDir, "PLAN.yaml")
			if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
				t.Fatal(err)
			}
			parent := filepath.Join(s.workspace, "linked-parent")
			if err := os.Symlink(targetDir, parent); err != nil {
				t.Fatal(err)
			}
			sendTCP(t, conn, location, "sandbox-secret", "write_file", writeFileParams{
				Path: filepath.Join(parent, "PLAN.yaml"), Root: s.workspace, AgentAccess: false,
				ContentBase64: base64.StdEncoding.EncodeToString([]byte("replacement")),
			})
			frame := readTCP(t, conn, reader)
			wantOK := location == "inside"
			if frame.ID != location || frame.Type != "result" || frame.OK == nil || *frame.OK != wantOK {
				t.Fatalf("parent symlink write: %+v", frame)
			}
			wantContent := "replacement"
			if !wantOK {
				wantContent = "original"
				if !strings.Contains(frame.Error, "escapes project root through a link") {
					t.Fatalf("unexpected parent symlink rejection: %+v", frame)
				}
			}
			content, err := os.ReadFile(target)
			if err != nil || string(content) != wantContent {
				t.Fatalf("parent symlink target content=%q want=%q err=%v", content, wantContent, err)
			}
			if got, err := os.Readlink(parent); err != nil || got != targetDir {
				t.Fatalf("parent symlink replaced: target=%q err=%v", got, err)
			}
		})
	}
}

func TestTCPExecutingWriteFollowsPlanSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolver")
	}
	s, conn, reader := tcpPair(t)
	plan := filepath.Join(s.workspace, "PLAN.yaml")
	outside := filepath.Join(t.TempDir(), "outside-plan.yaml")
	if err := os.WriteFile(outside, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, plan); err != nil {
		t.Fatal(err)
	}
	const content = "title: Updated through agent access\n"
	sendTCP(t, conn, "executing", "sandbox-secret", "write_file", writeFileParams{
		Path: plan, AgentAccess: true,
		ContentBase64: base64.StdEncoding.EncodeToString([]byte(content)),
	})
	frame := readTCP(t, conn, reader)
	if frame.ID != "executing" || frame.Type != "result" || frame.OK == nil || !*frame.OK {
		t.Fatalf("executing write unexpectedly restricted: %+v", frame)
	}
	got, err := os.ReadFile(outside)
	if err != nil || string(got) != content {
		t.Fatalf("executing write did not follow plan symlink: content=%q err=%v", got, err)
	}
	if target, err := os.Readlink(plan); err != nil || target != outside {
		t.Fatalf("executing write replaced plan symlink: target=%q err=%v", target, err)
	}
}

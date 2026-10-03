package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestTCPAttachmentReadConfinesSymlinkTargets(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires local Windows privilege; Linux exercises canonical resolver")
	}
	s, conn, reader := tcpPair(t)
	root := filepath.Join(s.workspace, "project")
	outside := filepath.Join(s.workspace, "private")
	for _, dir := range []string{root, outside} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	secret := filepath.Join(outside, "private.png")
	if err := os.WriteFile(secret, []byte("private-image"), 0600); err != nil {
		t.Fatal(err)
	}
	inside := filepath.Join(root, "safe.png")
	if err := os.WriteFile(inside, []byte("safe-image"), 0600); err != nil {
		t.Fatal(err)
	}
	links := map[string]string{"escape.png": secret, "dir": outside, "inside.png": inside}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	// The explicit tool path can read it; only external markers require confinement.
	sendTCP(t, conn, "explicit", "sandbox-secret", "read_file", readFileParams{Path: filepath.Join(root, "escape.png"), AgentAccess: true, MaxBytes: 101})
	if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
		t.Fatalf("explicit tool read unexpectedly restricted: %+v", frame)
	}
	for _, name := range []string{"escape.png", "dir/private.png"} {
		sendTCP(t, conn, name, "sandbox-secret", "read_file", readFileParams{Path: filepath.Join(root, name), Root: root, MaxBytes: 101})
		if frame := readTCP(t, conn, reader); frame.OK == nil || *frame.OK {
			t.Fatalf("escaped attachment accepted: %+v", frame)
		}
	}
	sendTCP(t, conn, "inside", "sandbox-secret", "read_file", readFileParams{Path: filepath.Join(root, "inside.png"), Root: root, MaxBytes: 101})
	frame := readTCP(t, conn, reader)
	if frame.OK == nil || !*frame.OK {
		t.Fatalf("internal symlink rejected: %+v", frame)
	}
	raw, _ := json.Marshal(frame.Result)
	var value struct {
		Content string `json:"content_base64"`
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatal(err)
	}
	got, err := base64.StdEncoding.DecodeString(value.Content)
	if err != nil || string(got) != "safe-image" {
		t.Fatalf("read=%q err=%v", got, err)
	}
}

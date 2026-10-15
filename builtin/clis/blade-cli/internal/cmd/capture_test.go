package cmd

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCaptureScreenshotSavesRemoteImageInSandbox(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "sandbox-session")
	var pngData bytes.Buffer
	if err := png.Encode(&pngData, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	frame, _ := json.Marshal(map[string]any{"data_base64": base64.StdEncoding.EncodeToString(pngData.Bytes())})
	var body map[string]any
	server := opsServer(t, "/api/sessions/sandbox-session/computers/mac/exec", map[string]any{"output": string(frame), "exit_code": 0}, &body)
	path := filepath.Join(t.TempDir(), "window.png")
	out, err := runRootForTest(t, server.URL, "capture", "--computer", "mac", "screenshot", "--name", "User's window", "--output", path)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(raw, pngData.Bytes()) {
		t.Fatalf("image mismatch: %v", err)
	}
	if !strings.Contains(out, path) || strings.Contains(out, "data_base64") {
		t.Fatalf("output = %s", out)
	}
	if body["command"] != `blade capture screenshot --name 'User'"'"'s window'` {
		t.Fatalf("command = %v", body["command"])
	}
}

func TestCaptureRemoteFailureDoesNotWriteImage(t *testing.T) {
	t.Setenv("BLADE_SESSION_ID", "s1")
	server := opsServer(t, "/api/sessions/s1/computers/mac/exec", map[string]any{"output": "屏幕录制未授权", "exit_code": 1}, nil)
	path := filepath.Join(t.TempDir(), "window.png")
	_, err := runRootForTest(t, server.URL, "capture", "--computer", "mac", "screenshot", "--id", "1", "--output", path)
	if err == nil || !strings.Contains(err.Error(), "屏幕录制未授权") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("unexpected output file: %v", err)
	}
}

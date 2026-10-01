package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"golang.org/x/sys/unix"
)

func TestTCPFileWriteStoresTagsAndEditPreservesThem(t *testing.T) {
	s, conn, reader := tcpPair(t)
	name := filepath.Join(s.workspace, "docs", "report.md")
	tags := []string{"财务", "AI 生成"}
	sendTCP(t, conn, "tagged", "sandbox-secret", "write_file", writeFileParams{
		Path: name, AgentAccess: true, ContentBase64: base64.StdEncoding.EncodeToString([]byte("report")), Tags: tags,
	})
	if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
		t.Fatalf("write=%+v", frame)
	}
	readTags := func() []string {
		t.Helper()
		buffer := make([]byte, 256)
		n, err := unix.Getxattr(name, "user.blade_agent.tags", buffer)
		if err != nil {
			t.Fatal(err)
		}
		var value []string
		if err := json.Unmarshal(buffer[:n], &value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	if got := readTags(); !reflect.DeepEqual(got, tags) {
		t.Fatalf("stored tags=%v", got)
	}
	sendTCP(t, conn, "edit", "sandbox-secret", "write_file", writeFileParams{
		Path: name, AgentAccess: true, ContentBase64: base64.StdEncoding.EncodeToString([]byte("edited")),
	})
	if frame := readTCP(t, conn, reader); frame.OK == nil || !*frame.OK {
		t.Fatalf("edit=%+v", frame)
	}
	content, err := os.ReadFile(name)
	if err != nil || string(content) != "edited" || !reflect.DeepEqual(readTags(), tags) {
		t.Fatalf("edit content=%q err=%v", content, err)
	}
	if err := setFileTags(filepath.Join(s.workspace, "missing"), tags); err != nil {
		t.Fatalf("optional missing-file metadata error=%v", err)
	}
}

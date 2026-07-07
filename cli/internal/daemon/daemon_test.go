package daemon

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestDispatchFileOps(t *testing.T) {
	workspace := t.TempDir()
	home := filepath.Join(workspace, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	server := &Server{
		workspace: workspace,
		home:      home,
	}

	writeParams, _ := json.Marshal(writeFileParams{
		Path:          "notes/hello.txt",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("hello")),
	})
	writeResp := server.dispatch(request{Method: "write_file", Params: writeParams})
	if !writeResp.OK {
		t.Fatalf("write_file failed: %+v", writeResp)
	}

	readParams, _ := json.Marshal(readFileParams{Path: "notes/hello.txt"})
	readResp := server.dispatch(request{Method: "read_file", Params: readParams})
	if !readResp.OK {
		t.Fatalf("read_file failed: %+v", readResp)
	}
	result, ok := readResp.Result.(map[string]string)
	if !ok {
		t.Fatalf("unexpected read result type: %T", readResp.Result)
	}
	data, err := base64.StdEncoding.DecodeString(result["content_base64"])
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "hello" {
		t.Fatalf("unexpected read content: %q", string(data))
	}

	listParams, _ := json.Marshal(listDirParams{Path: "notes"})
	listResp := server.dispatch(request{Method: "list_dir", Params: listParams})
	if !listResp.OK {
		t.Fatalf("list_dir failed: %+v", listResp)
	}
	rows, ok := listResp.Result.([]listDirEntry)
	if !ok {
		t.Fatalf("unexpected list result type: %T", listResp.Result)
	}
	if len(rows) != 1 || rows[0].Name != "hello.txt" {
		t.Fatalf("unexpected list result: %+v", rows)
	}
}

func TestResolvePathRejectsOutsideRoots(t *testing.T) {
	workspace := t.TempDir()
	server := &Server{
		workspace: workspace,
		home:      filepath.Join(workspace, "home"),
	}
	if _, err := server.resolvePath("../../etc/passwd"); err == nil {
		t.Fatal("expected resolvePath to reject outside path")
	}
}

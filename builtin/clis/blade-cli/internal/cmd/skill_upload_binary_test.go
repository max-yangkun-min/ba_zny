package cmd

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestSkillUploadDirectoryPreservesBinaryAndExecutable(t *testing.T) {
	root := t.TempDir()
	data := []byte{0x7f, 'E', 'L', 'F', 0, 0xff}
	if err := os.WriteFile(filepath.Join(root, "server"), data, 0755); err != nil {
		t.Fatal(err)
	}
	files, err := readResourceDirectory(root, true, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || !files[0].Executable || files[0].Encoding != "base64" || files[0].Content != base64.StdEncoding.EncodeToString(data) {
		t.Fatalf("wrong upload: %+v", files)
	}
	if _, err = readTextDirectory(root, true); err == nil {
		t.Fatal("Solution text upload accepted binary")
	}
}

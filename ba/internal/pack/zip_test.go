package pack

import (
	"archive/zip"
	"bytes"
	"os"
	"strings"
	"testing"
)

type zipEntry struct {
	name, body string
	mode       os.FileMode
}

func zipData(t *testing.T, entries ...zipEntry) []byte {
	t.Helper()
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.mode != 0 {
			h.SetMode(e.mode)
		}
		f, err := z.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}
func TestMiniappZip(t *testing.T) {
	for _, prefix := range []string{"", "my-app/"} {
		in, e := DecodeMiniappZip(zipData(t, zipEntry{prefix + "pack.json", `{"kind":"miniapp"}`, 0}, zipEntry{prefix + "ui/index.html", "hello", 0}, zipEntry{"__MACOSX/._app", "\x00", 0}, zipEntry{prefix + ".DS_Store", "junk", 0}))
		if e != nil || string(in.Manifest) != `{"kind":"miniapp"}` || in.Files["ui/index.html"] != "hello" || len(in.Files) != 1 {
			t.Fatal(in, e)
		}
	}
	for _, tc := range []struct {
		name    string
		entries []zipEntry
	}{
		{"absolute", []zipEntry{{"/pack.json", "{}", 0}}}, {"parent", []zipEntry{{"app/../pack.json", "{}", 0}}}, {"duplicate", []zipEntry{{"pack.json", "{}", 0}, {"pack.json", "{}", 0}}}, {"symlink", []zipEntry{{"pack.json", "target", os.ModeSymlink | 0777}}}, {"binary", []zipEntry{{"pack.json", "{}", 0}, {"a.png", "\x00PNG", 0}}}, {"utf8", []zipEntry{{"pack.json", string([]byte{255}), 0}}}, {"bomb", []zipEntry{{"pack.json", strings.Repeat("a", MaxPlatformPackageBytes+1), 0}}}, {"missing", []zipEntry{{"ui/a", "ok", 0}}}, {"backslash", []zipEntry{{`app\pack.json`, "{}", 0}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, e := DecodeMiniappZip(zipData(t, tc.entries...)); e == nil {
				t.Fatal("accepted")
			}
		})
	}
	entries := make([]zipEntry, MaxZipFiles+1)
	for i := range entries {
		entries[i] = zipEntry{"a", "", 0}
	}
	if _, e := DecodeMiniappZip(zipData(t, entries...)); e == nil {
		t.Fatal("file count")
	}
}

func TestMiniappZipSkipsMetadataBeforeReadingAndRejectsFilename(t *testing.T) {
	if _, err := DecodeMiniappZip(zipData(t, zipEntry{"pack.json", "{}", 0}, zipEntry{"__MACOSX/._huge", strings.Repeat("a", MaxPlatformPackageBytes+1), 0})); err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeMiniappZip(zipData(t, zipEntry{string([]byte{255}), "text", 0})); err == nil || !strings.Contains(err.Error(), "UTF-8") {
		t.Fatal(err)
	}
}

func TestMiniappZipRejectsSymlinkWithDirectoryBit(t *testing.T) {
	raw := zipData(t, zipEntry{"pack.json", "{}", 0}, zipEntry{"linked/", "", os.ModeSymlink | 0755})
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	mode := z.File[1].Mode()
	if !mode.IsDir() || mode&os.ModeSymlink == 0 {
		t.Fatal("fixture must have both type bits", mode)
	}
	if _, err = DecodeMiniappZip(raw); err == nil || !strings.Contains(err.Error(), "链接") {
		t.Fatal(err)
	}
}

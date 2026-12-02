package pack

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMiniappPermissionValidation(t *testing.T) {
	for _, test := range []struct{ kind, declaration, err string }{
		{"miniapp", "", ""},
		{"miniapp", `,"permissions":["me.read"]`, ""},
		{"miniapp", `,"permissions":["unknown.read"]`, "不认识的接口权限：unknown.read"},
		{"miniapp", `,"permissions":["me.read","me.read"]`, "重复的接口权限：me.read"},
		{"style", `,"permissions":[]`, "只有小程序可以声明接口权限"},
	} {
		raw := `{"name":"demo","kind":"` + test.kind + `","version":"1","title":"示例"` + test.declaration
		if test.kind == "miniapp" {
			raw += `,"components":[{"id":"demo.page","title":"示例","kind":"iframe","entry":"index.html","regions":["nav"]}]`
		}
		_, err := Parse([]byte(raw+"}"), map[string]string{"index.html": ""}, TrustPlatform)
		if test.err == "" && err != nil || test.err != "" && (err == nil || !strings.Contains(err.Error(), test.err)) {
			t.Errorf("%s%s: got %v, want %q", test.kind, test.declaration, err, test.err)
		}
	}
}

func TestMiniappUpgradePermissionPreview(t *testing.T) {
	s := styleStore(t, false)
	item := PackageInput{
		Manifest: json.RawMessage(`{"name":"demo","kind":"miniapp","version":"1","title":"示例","permissions":["me.read"],"components":[{"id":"demo.page","title":"示例","kind":"iframe","entry":"index.html","regions":["nav"]}]}`),
		Files:    map[string]string{"index.html": "<h1>示例</h1>"},
	}
	if err := s.SavePlatform(t.Context(), "miniapp", item.Manifest, item.Files); err != nil {
		t.Fatal(err)
	}
	item.Manifest = []byte(strings.ReplaceAll(strings.ReplaceAll(string(item.Manifest), `"version":"1"`, `"version":"2"`), `"me.read"`, `"me.read","llm"`))
	preview, err := s.PreviewMiniapp(t.Context(), item)
	if err != nil || len(preview.Permissions) != 2 || len(preview.AddedPermissions) != 1 || preview.AddedPermissions[0].Name != "llm" {
		t.Fatalf("preview: %+v, %v", preview, err)
	}
}

func TestMiniappGuideMatchesPermissionCatalog(t *testing.T) {
	raw, err := os.ReadFile("../../../docs/guides/miniapp-development.md")
	if err != nil {
		t.Fatal(err)
	}
	section := strings.SplitN(string(raw), "## 开放接口", 2)
	if len(section) != 2 {
		t.Fatal("missing Open API section")
	}
	wanted := map[string]bool{}
	for _, permission := range Permissions() {
		if len(permission.Routes) == 0 {
			wanted["`"+permission.Name+"`|无 HTTP 透传"] = true
		}
		for _, route := range permission.Routes {
			wanted["`"+permission.Name+"`|`"+route.Method+" "+route.Pattern+"`"] = true
		}
	}
	for _, line := range strings.Split(strings.SplitN(section[1], "\n## ", 2)[0], "\n") {
		if !strings.HasPrefix(line, "| `") {
			continue
		}
		columns := strings.Split(line, "|")
		if len(columns) < 4 {
			t.Fatalf("invalid guide table row %q", line)
		}
		entry := strings.TrimSpace(columns[1]) + "|" + strings.TrimSpace(columns[2])
		if !wanted[entry] {
			t.Errorf("unexpected or duplicate guide route %s", entry)
		}
		delete(wanted, entry)
	}
	if len(wanted) != 0 {
		t.Errorf("undocumented permissions: %v", wanted)
	}
}

func TestMiniappExampleManifests(t *testing.T) {
	for _, name := range []string{"skill-ranking", "my-session-stats", "session-summary", "ai-drawing-wall", "minimal-search"} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join("../../../examples/miniapps", name)
			raw, err := os.ReadFile(filepath.Join(dir, "pack.json"))
			if err != nil {
				t.Fatal(err)
			}
			files := map[string]string{}
			var manifest Manifest
			if err := json.Unmarshal(raw, &manifest); err != nil {
				t.Fatal(err)
			}
			for _, path := range []string{manifest.Components[0].Entry, "persona.md"} {
				data, err := os.ReadFile(filepath.Join(dir, path))
				if errors.Is(err, os.ErrNotExist) && path == "persona.md" {
					continue
				}
				if err != nil {
					t.Fatal(err)
				}
				files[path] = string(data)
			}
			if manifest, err := Parse(raw, files, TrustPlatform); err != nil || manifest.Name != name || manifest.Kind != "miniapp" {
				t.Fatal(manifest.Name, manifest.Kind, err)
			}
		})
	}
}

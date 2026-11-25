package pack

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCopyDefinitionsAndFallback(t *testing.T) {
	base := original(t)
	if got := base.copyDefinitions["factory.hero.badge"]; got.Text == "" || !got.Hideable {
		t.Fatalf("missing original badge: %+v", got)
	}
	raw, err := json.Marshal(Manifest{Name: UnitName, Kind: "unit", Version: "1", Title: "自定义", Strings: map[string]string{
		"factory.hero.badge": "",
		"factory.hero.title": "",
		"home.greeting":      strings.Repeat("界", 500),
		"skills.hero.title":  strings.Repeat("界", 501),
		"unknown":            "忽略",
	}})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := Parse(raw, nil, TrustPlatform)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := ReadStoredManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	for _, manifest := range []Manifest{parsed, stored} {
		p := Resolve(base, []Package{{Manifest: manifest, Enabled: true, Source: "unit"}})
		badge, ok := p.Strings["factory.hero.badge"]
		if !ok || badge != "" || len(p.Strings) != 2 || len(p.Warnings) != 3 || len([]rune(p.Strings["home.greeting"])) != 500 {
			t.Fatalf("strings: %+v, warnings: %+v", p.Strings, p.Warnings)
		}
	}
}

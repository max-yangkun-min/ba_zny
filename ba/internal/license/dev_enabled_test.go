//go:build blade_dev

package license

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

func TestPythonUnlockGolden(t *testing.T) {
	raw, err := os.ReadFile("testdata/unlock.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		PublicKey string `json:"public_key"`
		Cases     []struct {
			Name, Payload, Canonical, Token string
			Valid                           bool
		}
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1800000000, 0)
	for _, f := range fixtures.Cases {
		t.Run(f.Name, func(t *testing.T) {
			canonical, _, err := canonicalPayload([]byte(f.Payload))
			if err != nil || string(canonical) != f.Canonical {
				t.Fatalf("canonical mismatch: %q %v", canonical, err)
			}
			if got := verifyUnlock(f.Token, fixtures.PublicKey, now); got != f.Valid {
				t.Fatalf("got %v want %v", got, f.Valid)
			}
			if verifyUnlock(strings.Replace(f.Token, "bdlu2.", "bad.", 1), fixtures.PublicKey, now) {
				t.Fatal("accepted prefix tamper")
			}
			if verifyUnlock(f.Token, fixtures.PublicKey, time.Unix(4102444800, 0)) {
				t.Fatal("accepted expired unlock")
			}
			if verifyUnlock(f.Token, unlockPublicKey, now) {
				t.Fatal("test fixture signed by production key")
			}
		})
	}
	if _, err := parseUnlockKey(unlockPublicKey); err != nil {
		t.Fatal("deployed public key failed parsing", err)
	}
}
func TestInvalidUnlockInputs(t *testing.T) {
	for _, s := range []string{`null`, `[]`, `{"exp":true} trailing`, `{"exp":NaN}`, `{"exp":1e999}`, `{"s":"\ud800"}`, `{"s":"\udc00"}`, string([]byte{'{', '"', 'x', '"', ':', '"', 0xff, '"', '}'})} {
		if _, _, err := canonicalPayload([]byte(s)); err == nil {
			t.Fatalf("accepted invalid JSON %q", s)
		}
	}
	for _, s := range []string{"", "bdlu2...", "bdlu2.???.???", "bdlu2.e30.AA"} {
		if verifyUnlock(s, unlockPublicKey, time.Now()) {
			t.Fatal(s)
		}
	}
	t.Setenv("BLADE_ENV", " PrOdUcTiOn ")
	t.Setenv("BLADE_DEV_LICENSE_UNLOCK", "bdlu2.placeholder.signature")
	if devUnlocked(time.Now()) {
		t.Fatal("production unlock")
	}
}

package serviceauth

import (
	"bytes"
	"encoding/base64"
	"reflect"
	"testing"
)

func TestRuntimeEnvBindingAndRandomNonce(t *testing.T) {
	key := bytes.Repeat([]byte{1}, 32)
	env := map[string]string{"API_KEY": "secret", "seat_ip": "中文"}
	a, err := EncryptRuntimeEnv(key, "s1", "r1", env)
	if err != nil {
		t.Fatal(err)
	}
	b, err := EncryptRuntimeEnv(key, "s1", "r1", env)
	if err != nil || a == b {
		t.Fatalf("nonce reused: %v", err)
	}
	got, err := DecryptRuntimeEnv(key, "s1", "r1", a)
	if err != nil || !reflect.DeepEqual(got, env) {
		t.Fatalf("round trip: %v %v", got, err)
	}
	for _, ids := range [][2]string{{"s2", "r1"}, {"s1", "r2"}} {
		if _, err := DecryptRuntimeEnv(key, ids[0], ids[1], a); err == nil {
			t.Fatal("AAD substitution accepted")
		}
	}
	raw, _ := base64.StdEncoding.DecodeString(a)
	raw[len(raw)-1] ^= 1
	if _, err := DecryptRuntimeEnv(key, "s1", "r1", base64.StdEncoding.EncodeToString(raw)); err == nil {
		t.Fatal("tampering accepted")
	}
	if _, err := DecryptRuntimeEnv(bytes.Repeat([]byte{2}, 32), "s1", "r1", a); err == nil {
		t.Fatal("wrong key accepted")
	}
}

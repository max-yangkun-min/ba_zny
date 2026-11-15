package serviceauth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const PurposePrefix = "ba-purpose-v1."

type PurposeCredential struct {
	Purpose string `json:"purpose"`
	Token   string `json:"token"`
	Expires int64  `json:"expires"`
}

func (c PurposeCredential) CanDecide() bool { return c.Purpose == "backend" || c.Purpose == "owner" }
func purposeCipher(key []byte) (cipher.AEAD, error) {
	if _, err := valid(key); err != nil {
		return nil, err
	}
	derived, err := hkdf.Key(sha256.New, key, nil, "blade-agent/credential-purpose/v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(derived)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// The encrypted envelope never exposes the underlying user credential to a sandbox.
// Purpose is authenticated, not a caller-selected header or PAT display name.
func SealCredential(key []byte, purpose, token string, expires time.Time) (string, error) {
	if (purpose != "runtime" && purpose != "backend" && purpose != "owner") || token == "" || strings.HasPrefix(token, PurposePrefix) {
		return "", errors.New("invalid credential purpose")
	}
	aead, err := purposeCipher(key)
	if err != nil {
		return "", err
	}
	raw, err := json.Marshal(PurposeCredential{purpose, token, expires.Unix()})
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return "", err
	}
	prefix := PurposePrefix + purpose + "."
	return prefix + base64.RawURLEncoding.EncodeToString(aead.Seal(nonce, nonce, raw, []byte(prefix))), nil
}

func OpenCredential(key []byte, token string, now time.Time) (PurposeCredential, error) {
	var value PurposeCredential
	if !strings.HasPrefix(token, PurposePrefix) {
		return value, errors.New("not a purpose credential")
	}
	purpose, encoded, ok := strings.Cut(strings.TrimPrefix(token, PurposePrefix), ".")
	if !ok || (purpose != "runtime" && purpose != "backend" && purpose != "owner") {
		return value, errors.New("invalid credential purpose")
	}
	aead, err := purposeCipher(key)
	if err != nil {
		return value, err
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || len(raw) < aead.NonceSize()+aead.Overhead() {
		return value, errors.New("invalid purpose credential")
	}
	raw, err = aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], []byte(PurposePrefix+purpose+"."))
	if err != nil {
		return value, errors.New("invalid purpose credential")
	}
	if json.Unmarshal(raw, &value) != nil || value.Purpose != purpose || value.Expires <= now.Unix() || value.Token == "" || strings.HasPrefix(value.Token, PurposePrefix) {
		return PurposeCredential{}, errors.New("invalid or expired purpose credential")
	}
	return value, nil
}

// Credential management endpoints would let the runtime recover the underlying PAT.
func RuntimePathAllowed(path string) bool {
	if path == "/api/auth/sdk/authorize" {
		return true
	}
	for _, p := range []string{"/api/auth", "/api/user/api-keys", "/api/user/pat", "/api/admin", "/api/subaccounts"} {
		if path == p || strings.HasPrefix(path, p+"/") {
			return false
		}
	}
	return true
}

// RuntimeRequestAllowed protects owner settings without blocking normal reads.
func RuntimeRequestAllowed(method, path string) bool {
	if !RuntimePathAllowed(path) {
		return false
	}
	path = strings.TrimRight(path, "/")
	if method != "GET" && method != "HEAD" && strings.HasPrefix(path, "/api/connectors/") && (strings.HasSuffix(path, "/rules") || strings.HasSuffix(path, "/push-settings")) {
		return false
	}
	return true
}

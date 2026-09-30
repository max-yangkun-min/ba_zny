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
)

// RuntimeEnv uses HKDF-SHA256 (empty salt, this dedicated info), AES-256-GCM,
// and standard base64(nonce || ciphertext || tag). AAD is JSON [session, run].
const runtimeEnvInfo = "blade-agent/runtime-env/v1"

func runtimeEnvCipher(key []byte) (cipher.AEAD, error) {
	if _, err := valid(key); err != nil {
		return nil, err
	}
	derived, err := hkdf.Key(sha256.New, key, nil, runtimeEnvInfo, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(derived)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
func runtimeEnvAAD(sessionID, runID string) ([]byte, error) {
	if sessionID == "" || runID == "" {
		return nil, errors.New("runtime environment requires session and run IDs")
	}
	return json.Marshal([]string{sessionID, runID})
}
func EncryptRuntimeEnv(key []byte, sessionID, runID string, env map[string]string) (string, error) {
	aead, err := runtimeEnvCipher(key)
	if err != nil {
		return "", err
	}
	aad, err := runtimeEnvAAD(sessionID, runID)
	if err != nil {
		return "", err
	}
	if env == nil {
		env = map[string]string{}
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, raw, aad)), nil
}
func DecryptRuntimeEnv(key []byte, sessionID, runID, encoded string) (map[string]string, error) {
	aead, err := runtimeEnvCipher(key)
	if err != nil {
		return nil, err
	}
	aad, err := runtimeEnvAAD(sessionID, runID)
	if err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(raw) < aead.NonceSize()+aead.Overhead() {
		return nil, errors.New("invalid encrypted runtime environment")
	}
	plaintext, err := aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], aad)
	if err != nil {
		return nil, errors.New("runtime environment authentication failed")
	}
	var env map[string]string
	if err := json.Unmarshal(plaintext, &env); err != nil {
		return nil, errors.New("invalid runtime environment values")
	}
	return env, nil
}

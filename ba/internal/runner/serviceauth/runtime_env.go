package serviceauth

import (
	"bytes"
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

// RuntimeSecrets exists only in an authenticated envelope or this run's memory.
// RegistryToken must never be merged into the sandbox environment.
type RuntimeSecrets struct {
	RuntimeEnv    map[string]string `json:"runtime_env"`
	RegistryToken string            `json:"registry_token"`
}

func EncryptRuntimeSecrets(key []byte, sessionID, runID string, secrets RuntimeSecrets) (string, error) {
	aead, err := runtimeEnvCipher(key)
	if err != nil {
		return "", err
	}
	aad, err := runtimeEnvAAD(sessionID, runID)
	if err != nil {
		return "", err
	}
	if secrets.RuntimeEnv == nil {
		secrets.RuntimeEnv = map[string]string{}
	}
	raw, err := json.Marshal(secrets)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, raw, aad)), nil
}
func DecryptRuntimeSecrets(key []byte, sessionID, runID, encoded string) (RuntimeSecrets, error) {
	aead, err := runtimeEnvCipher(key)
	if err != nil {
		return RuntimeSecrets{}, err
	}
	aad, err := runtimeEnvAAD(sessionID, runID)
	if err != nil {
		return RuntimeSecrets{}, err
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(raw) < aead.NonceSize()+aead.Overhead() {
		return RuntimeSecrets{}, errors.New("invalid encrypted runtime environment")
	}
	plaintext, err := aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], aad)
	if err != nil {
		return RuntimeSecrets{}, errors.New("runtime environment authentication failed")
	}
	var secrets RuntimeSecrets
	decoder := json.NewDecoder(bytes.NewReader(plaintext))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&secrets); err != nil || secrets.RuntimeEnv == nil {
		return RuntimeSecrets{}, errors.New("invalid runtime credentials")
	}
	return secrets, nil
}

func EncryptRuntimeEnv(key []byte, sessionID, runID string, env map[string]string) (string, error) {
	return EncryptRuntimeSecrets(key, sessionID, runID, RuntimeSecrets{RuntimeEnv: env})
}
func DecryptRuntimeEnv(key []byte, sessionID, runID, encoded string) (map[string]string, error) {
	secrets, err := DecryptRuntimeSecrets(key, sessionID, runID, encoded)
	return secrets.RuntimeEnv, err
}

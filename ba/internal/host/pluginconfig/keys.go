// Package pluginconfig owns encrypted plugin settings; callers supply verified identities.
package pluginconfig

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
)

const SecretsDir = "/app/data/plugin-secrets"
const ControlDir = "/app/data/plugin-control"

var ErrRestore = errors.New("插件凭据密钥缺失或损坏，请恢复密钥与数据库的配套备份")

type Keys struct {
	AEAD    cipher.AEAD
	Signing ed25519.PrivateKey
}

// publish uses an atomic hard link: concurrent gateways cannot replace the winner.
func publish(dir, name string, data []byte) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".key-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	err = os.Link(f.Name(), filepath.Join(dir, name))
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	return err
}
func keyFile(dir, name string, size int, existing bool) ([]byte, error) {
	path := filepath.Join(dir, name)
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if existing {
			return nil, ErrRestore
		}
		b = make([]byte, size)
		if _, err = rand.Read(b); err != nil {
			return nil, err
		}
		if err = publish(dir, name, b); err != nil {
			return nil, err
		}
		b, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, err
	}
	if len(b) != size {
		return nil, ErrRestore
	}
	if err = os.Chmod(path, 0600); err != nil {
		return nil, err
	}
	return b, nil
}
func LoadKeys(dir, control string, hasCiphertext bool) (*Keys, error) {
	master, err := keyFile(dir, "master.key", 32, hasCiphertext)
	if err != nil {
		return nil, err
	}
	seed, err := keyFile(dir, "signing.key", ed25519.SeedSize, hasCiphertext)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(master)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	signing := ed25519.NewKeyFromSeed(seed)
	// Public trust belongs to the control volume, never the runner identity root.
	if err = publish(control, "gateway.pub", signing.Public().(ed25519.PublicKey)); err != nil {
		return nil, err
	}
	pub, err := os.ReadFile(filepath.Join(control, "gateway.pub"))
	if err != nil {
		return nil, err
	}
	if string(pub) != string(signing.Public().(ed25519.PublicKey)) {
		return nil, ErrRestore
	}
	if _, err = keyFile(control, "host.token", 32, false); err != nil {
		return nil, err
	}
	return &Keys{aead, signing}, nil
}
func (k *Keys) encrypt(raw, aad []byte) (string, error) {
	nonce := make([]byte, k.AEAD.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(k.AEAD.Seal(nonce, nonce, raw, aad)), nil
}
func (k *Keys) decrypt(value string, aad []byte) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(b) < k.AEAD.NonceSize() {
		return nil, ErrRestore
	}
	n := k.AEAD.NonceSize()
	raw, err := k.AEAD.Open(nil, b[:n], b[n:], aad)
	if err != nil {
		return nil, ErrRestore
	}
	return raw, nil
}

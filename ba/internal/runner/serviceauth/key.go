// Package serviceauth shares one workspace key between the server and runner.
package serviceauth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const fileName = ".runner-service-key"

// LoadOrCreate uses a link into place so a second process never reads a
// partially written key. The key is stable across server and runner restarts.
func LoadOrCreate(workspace string) ([]byte, error) {
	path := filepath.Join(workspace, fileName)
	key, err := os.ReadFile(path)
	if err == nil {
		return valid(key)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	tmp, err := os.CreateTemp(workspace, ".runner-service-key-")
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err = tmp.Chmod(0600); err != nil {
		return nil, err
	}
	candidate := make([]byte, 32)
	if _, err = rand.Read(candidate); err != nil {
		return nil, err
	}
	if _, err = tmp.Write(candidate); err != nil {
		return nil, err
	}
	if err = tmp.Sync(); err != nil {
		return nil, err
	}
	if err = os.Link(tmp.Name(), path); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	key, err = os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return valid(key)
}

func valid(key []byte) ([]byte, error) {
	if len(key) != 32 {
		return nil, fmt.Errorf("invalid runner service key length")
	}
	return key, nil
}

func Bearer(key []byte) string { return "Bearer " + hex.EncodeToString(key) }

// DaemonToken binds the shared key to one sandbox container. It is never
// written to the event log or Redis.
func DaemonToken(key []byte, containerID string) (string, error) {
	if _, err := valid(key); err != nil {
		return "", err
	}
	if containerID == "" {
		return "", errors.New("container ID is required")
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(containerID))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

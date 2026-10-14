package server

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
)

// The value comes from the trusted Python handshake, never the event payload.
// Keep the same atomic file contract as Python's SessionAccessHostStore so all
// input entrances publish the current origin before either queueing or preparing.
func refreshSessionAccessHost(workspace, sid string, value json.RawMessage) error {
	if len(value) == 0 || string(value) == "null" {
		return nil
	}
	if sid == "" || sid == "." || sid == ".." || strings.ContainsAny(sid, "/\\") || !json.Valid(value) {
		return errors.New("invalid session access host")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	path := ".resource-meta/" + sid
	if err = root.MkdirAll(path, 0700); err != nil {
		return err
	}
	dir, err := root.OpenRoot(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	var suffix [8]byte
	if _, err = rand.Read(suffix[:]); err != nil {
		return err
	}
	name := ".access-host-" + hex.EncodeToString(suffix[:])
	file, err := dir.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer dir.Remove(name)
	_, err = file.Write(value)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return dir.Rename(name, "access-host.json")
}

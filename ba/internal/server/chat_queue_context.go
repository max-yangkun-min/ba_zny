package server

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"io"
	"os"
	"strings"
)

func clearQueueRequestContext(workspace, sid, request string) error {
	return updateQueueRequestContext(workspace, sid, request, false)
}
func markQueueRequestContext(workspace, sid, request string) error {
	return updateQueueRequestContext(workspace, sid, request, true)
}

// Channel Context is server-private metadata, never a sandbox mount. Use the
// same global lifecycle and per-directory locks as Python's SessionManager.
// Database changes commit before acquiring these file locks.
func updateQueueRequestContext(workspace, sid, request string, queued bool) error {
	if sid == "" || sid == "." || sid == ".." || strings.ContainsAny(sid, "/\\") {
		return errors.New("invalid session ID")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	meta, err := root.OpenRoot(".resource-meta")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer meta.Close()
	unlock, err := lockQueueContextFile(meta, "mcp-lifecycle.lock")
	if err != nil {
		return err
	}
	defer unlock()
	directory, err := meta.OpenRoot(sid + "/channel-context")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer directory.Close()
	unlockContext, err := lockQueueContextFile(directory, "channel-context.lock")
	if err != nil {
		return err
	}
	defer unlockContext()
	digest := sha256.Sum256([]byte(request))
	name := hex.EncodeToString(digest[:]) + ".json"
	if !queued {
		err = directory.Remove(name)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	file, err := directory.Open(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var value map[string]json.RawMessage
	// Validated channel payloads are below 256 KiB; leave room for JSON escaping.
	err = json.NewDecoder(io.LimitReader(file, 1<<20)).Decode(&value)
	file.Close()
	if err != nil {
		return err
	}
	var contextValue map[string]json.RawMessage
	if json.Unmarshal(value["context"], &contextValue) != nil || contextValue == nil {
		return nil
	}
	value["queued"] = json.RawMessage(`true`)
	var suffix [8]byte
	if _, err = rand.Read(suffix[:]); err != nil {
		return err
	}
	temp := name + ".tmp-" + hex.EncodeToString(suffix[:])
	output, err := directory.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer directory.Remove(temp)
	encoder := json.NewEncoder(output)
	encoder.SetEscapeHTML(false)
	if err = encoder.Encode(value); err == nil {
		err = output.Sync()
	}
	closeErr := output.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return directory.Rename(temp, name)
}

func queueRequestContextExists(workspace, sid, request string) (bool, error) {
	if sid == "" || sid == "." || sid == ".." || strings.ContainsAny(sid, "/\\") {
		return false, errors.New("invalid session ID")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return false, err
	}
	defer root.Close()
	digest := sha256.Sum256([]byte(request))
	_, err = root.Stat(".resource-meta/" + sid + "/channel-context/" + hex.EncodeToString(digest[:]) + ".json")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// Runs after consumption commits and releases SQL locks. Most sessions have
// no channel Context; avoid loading their histories at all.
func cleanupTerminalQueueContexts(workspace, sid string) error {
	if sid == "" || sid == "." || sid == ".." || strings.ContainsAny(sid, "/\\") {
		return errors.New("invalid session ID")
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	directory, err := root.Open(".resource-meta/" + sid + "/channel-context")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	files, err := directory.ReadDir(-1)
	directory.Close()
	if err != nil {
		return err
	}
	pending := map[string]bool{}
	for _, file := range files {
		if strings.HasSuffix(file.Name(), ".json") {
			pending[file.Name()] = true
		}
	}
	if len(pending) == 0 {
		return nil
	}
	history, err := sessions.ReadRootMetadataAt(workspace, sid)
	if err != nil {
		return err
	}
	requests := map[string]string{}
	for _, entry := range history.Entries {
		var run string
		_ = json.Unmarshal(entry.Extra["run_id"], &run)
		if entry.Kind == "run_start" {
			var spec struct {
				Request string `json:"client_request_id"`
			}
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
			if spec.Request != "" {
				requests[run] = spec.Request
			}
		}
		if entry.Kind == "run_end" && requests[run] != "" {
			request := requests[run]
			digest := sha256.Sum256([]byte(request))
			name := hex.EncodeToString(digest[:]) + ".json"
			if pending[name] {
				if err := clearQueueRequestContext(workspace, sid, request); err != nil {
					return err
				}
				delete(pending, name)
			}
		}
	}
	return nil
}

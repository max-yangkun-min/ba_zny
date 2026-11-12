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

type queueInputMeta struct {
	InputKind  string `json:"input_kind,omitempty"`
	ReceivedAt string `json:"received_at,omitempty"`
	TimeZone   string `json:"time_zone,omitempty"`
}

func validQueueComponent(value string) bool {
	return value != "" && value != "." && value != ".." && !strings.ContainsAny(value, "/\\")
}

func saveQueueInputMeta(workspace, sid, itemID string, meta queueInputMeta) error {
	if workspace == "" || !validQueueComponent(sid) || !validQueueComponent(itemID) {
		return nil
	}
	if meta.InputKind == "" && meta.ReceivedAt == "" && meta.TimeZone == "" {
		return nil
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return err
	}
	defer root.Close()
	for _, dir := range []string{".resource-meta", ".resource-meta/" + sid, ".resource-meta/" + sid + "/input-meta"} {
		if err := root.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	directory, err := root.OpenRoot(".resource-meta/" + sid + "/input-meta")
	if err != nil {
		return err
	}
	defer directory.Close()
	unlockMeta, err := lockQueueContextFile(directory, "input-meta.lock")
	if err != nil {
		return err
	}
	defer unlockMeta()
	digest := sha256.Sum256([]byte(itemID))
	name := hex.EncodeToString(digest[:]) + ".json"
	if existingFile, openErr := directory.Open(name); openErr == nil {
		var existing queueInputMeta
		decodeErr := json.NewDecoder(io.LimitReader(existingFile, 64<<10)).Decode(&existing)
		_ = existingFile.Close()
		if decodeErr == nil {
			if existing.InputKind != "" {
				meta.InputKind = existing.InputKind
			}
			if existing.ReceivedAt != "" {
				meta.ReceivedAt = existing.ReceivedAt
			}
			if existing.TimeZone != "" {
				meta.TimeZone = existing.TimeZone
			}
			if existing == meta {
				return nil
			}
		}
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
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
	if err = encoder.Encode(meta); err == nil {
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

func readQueueInputMeta(workspace, sid, itemID string) (queueInputMeta, error) {
	if workspace == "" || !validQueueComponent(sid) || !validQueueComponent(itemID) {
		return queueInputMeta{}, nil
	}
	root, err := os.OpenRoot(workspace)
	if errors.Is(err, os.ErrNotExist) {
		return queueInputMeta{}, nil
	}
	if err != nil {
		return queueInputMeta{}, err
	}
	defer root.Close()
	digest := sha256.Sum256([]byte(itemID))
	file, err := root.Open(".resource-meta/" + sid + "/input-meta/" + hex.EncodeToString(digest[:]) + ".json")
	if errors.Is(err, os.ErrNotExist) {
		return queueInputMeta{}, nil
	}
	if err != nil {
		return queueInputMeta{}, err
	}
	defer file.Close()
	var meta queueInputMeta
	if err := json.NewDecoder(io.LimitReader(file, 64<<10)).Decode(&meta); err != nil {
		return queueInputMeta{}, err
	}
	return meta, nil
}

func clearQueueInputMeta(workspace, sid, itemID string) error {
	if workspace == "" || !validQueueComponent(sid) || !validQueueComponent(itemID) {
		return nil
	}
	root, err := os.OpenRoot(workspace)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	digest := sha256.Sum256([]byte(itemID))
	err = root.Remove(".resource-meta/" + sid + "/input-meta/" + hex.EncodeToString(digest[:]) + ".json")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

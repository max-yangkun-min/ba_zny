package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Python configuration commits, credential rotation and catalog refresh hold
// this lock exclusively. Readers keep one snapshot through all local reads;
// network dispatch happens after the lock is released.
func LockConfiguration(workspace, sessionID string) (func(), error) {
	if sessionID == "" || strings.ContainsAny(sessionID, "/\\") || sessionID == ".." {
		return nil, errors.New("会话 ID 无效")
	}
	return lockConfigurationDirectory(filepath.Join(workspace, ".resource-meta", sessionID))
}

// LockSessionDetails protects the durable Solution/setup and SQL binding together.
// Unlike resource metadata, .blade already exists for sessions without MCP sources.
func LockSessionDetails(workspace, sessionID string) (func(), error) {
	if sessionID == "" || strings.ContainsAny(sessionID, "/\\") || sessionID == ".." {
		return nil, errors.New("会话 ID 无效")
	}
	return lockConfigurationDirectory(filepath.Join(workspace, sessionID, ".blade"))
}

func lockConfigurationDirectory(directory string) (func(), error) {
	root, err := os.OpenRoot(directory)
	if errors.Is(err, os.ErrNotExist) {
		// An absent directory is an empty snapshot. Callers must return
		// that snapshot instead of reopening a directory created concurrently.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	file, err := root.OpenFile("configuration.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := lockConfigurationRead(file); err != nil {
		file.Close()
		return nil, err
	}
	return func() { _ = file.Close() }, nil
}

type ConfigurationStamp struct {
	Revision   uint64 `json:"revision"`
	Generation uint64 `json:"publication_generation"`
}

// ReadConfigurationStamp reads a committed snapshot, including during the
// preclaim window when another process may be publishing a configuration.
func ReadConfigurationStamp(workspace, sessionID string) (ConfigurationStamp, error) {
	unlock, err := LockConfiguration(workspace, sessionID)
	if err != nil || unlock == nil {
		return ConfigurationStamp{}, err
	}
	defer unlock()
	root, err := os.OpenRoot(filepath.Join(workspace, ".resource-meta", sessionID))
	if err != nil {
		return ConfigurationStamp{}, err
	}
	defer root.Close()
	file, err := root.Open("session-configuration.json")
	if errors.Is(err, os.ErrNotExist) {
		return ConfigurationStamp{}, nil
	}
	if err != nil {
		return ConfigurationStamp{}, err
	}
	defer file.Close()
	var metadata ConfigurationStamp
	if err := json.NewDecoder(file).Decode(&metadata); err != nil {
		return ConfigurationStamp{}, fmt.Errorf("read session configuration revision: %w", err)
	}
	return metadata, nil
}

// ReadEnableThinking is shared by detail, list and search projections. Configuration
// overrides preserve the immutable history header; an explicit null resets to auto.
func ReadEnableThinking(workspace, sessionID string) any {
	if workspace == "" || sessionID == "" || strings.ContainsAny(sessionID, "/\\") || sessionID == ".." {
		return nil
	}
	root, err := filepath.Abs(workspace)
	if err != nil {
		return nil
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return nil
	}
	if file, err := OpenRegularNoFollow(root, filepath.Join(".resource-meta", sessionID, "session-configuration.json")); err == nil {
		var metadata map[string]json.RawMessage
		decodeErr := json.NewDecoder(file).Decode(&metadata)
		file.Close()
		if raw, exists := metadata["enable_thinking"]; decodeErr == nil && exists {
			var value *bool
			if json.Unmarshal(raw, &value) == nil {
				if value == nil {
					return nil
				}
				return *value
			}
		}
	}
	file, err := OpenRegularNoFollow(root, filepath.Join(sessionID, ".blade", "history", "session.jsonl"))
	if err != nil {
		return nil
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, 2*1024*1024))
	for {
		var entry struct {
			Kind           string `json:"kind"`
			EnableThinking *bool  `json:"enable_thinking"`
		}
		if err := decoder.Decode(&entry); err != nil {
			return nil
		}
		if entry.Kind == "session_header" {
			if entry.EnableThinking == nil {
				return nil
			}
			return *entry.EnableThinking
		}
	}
}

// GetConfigurationSnapshot pairs a fresh SQL row with file-backed configuration.
// List/search candidate rows may predate a commit, so projections refresh under
// the same read boundary as detail. Callers release after building the payload.
func (r *Reader) GetConfigurationSnapshot(ctx context.Context, workspace, id string) (*Session, func(), error) {
	unlock, err := LockSessionDetails(workspace, id)
	if err != nil {
		return nil, nil, err
	}
	if unlock == nil {
		unlock = func() {}
	}
	session, err := r.Get(ctx, id)
	if err != nil || session == nil {
		unlock()
		return session, nil, err
	}
	return session, unlock, nil
}

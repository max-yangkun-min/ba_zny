package sessions

import (
	"errors"
	"os"
	"path/filepath"
)

type cacheFileStamp struct {
	device, inode           uint64
	size, modified, changed int64
}

func cacheStamp(info os.FileInfo) (cacheFileStamp, bool) {
	if !info.Mode().IsRegular() {
		return cacheFileStamp{}, false
	}
	device, inode, changed, ok := cacheFileSystemIdentity(info)
	return cacheFileStamp{device, inode, info.Size(), info.ModTime().UnixNano(), changed}, ok
}

// MCPPrefixFiles covers publications that may bypass the session configuration
// revision: catalog refresh and credential rotation/revocation.
type MCPPrefixFiles [3]cacheFileStamp

func ReadMCPPrefixFiles(workspace, sessionID string) (MCPPrefixFiles, bool) {
	var stamp MCPPrefixFiles
	unlock, err := LockConfiguration(workspace, sessionID)
	if err != nil {
		return stamp, false
	}
	if unlock == nil {
		return stamp, true
	}
	defer unlock()
	root, err := os.OpenRoot(filepath.Join(workspace, ".resource-meta", sessionID))
	if err != nil {
		return stamp, false
	}
	defer root.Close()
	for i, name := range [...]string{"mcp-sources.json", "mcp-tool-catalog.json", "mcp-credentials.json"} {
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return stamp, false
		}
		var ok bool
		if stamp[i], ok = cacheStamp(info); !ok {
			return stamp, false
		}
	}
	return stamp, true
}

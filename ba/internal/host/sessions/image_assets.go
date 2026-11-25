package sessions

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var imageAssetID = regexp.MustCompile(`^[a-f0-9]{64}$`)
var imageAssetURL = regexp.MustCompile(`^/api/sessions/([^/]+)/media/([a-f0-9]{64})$`)

func CopyReplayMessageImages(sourceWorkspace, sourceID, workspace, targetID string, message json.RawMessage) error {
	for _, asset := range ReplayMessageImageIDs(sourceID, message) {
		if err := copyReplayImage(sourceWorkspace, sourceID, workspace, targetID, asset); err != nil {
			return err
		}
	}
	return nil
}

func ReplayMessageImageIDs(sourceID string, message json.RawMessage) []string {
	if !imageNodeType.Match(message) {
		return nil
	}
	var value any
	if err := json.Unmarshal(message, &value); err != nil {
		return nil
	}
	var ids []string
	var collect func(any)
	collect = func(value any) {
		switch node := value.(type) {
		case []any:
			for _, item := range node {
				collect(item)
			}
		case map[string]any:
			if node["type"] == "image_url" {
				part, _ := node["image_url"].(map[string]any)
				url, _ := part["url"].(string)
				match := imageAssetURL.FindStringSubmatch(url)
				if len(match) == 3 && match[1] == sourceID {
					ids = append(ids, match[2])
					return
				}
			}
			for _, item := range node {
				collect(item)
			}
		}
	}
	collect(value)
	return ids
}

func copyReplayImage(sourceWorkspace, sourceID, workspace, targetID, asset string) error {
	if existing, err := OpenImageAsset(workspace, targetID, asset, ""); err == nil {
		return existing.Close()
	}
	file, err := OpenImageAsset(sourceWorkspace, sourceID, asset, "")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	const maxBytes = 32 << 20
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxBytes || fmt.Sprintf("%x", sha256.Sum256(data)) != asset {
		return errors.New("invalid replay image asset")
	}
	_, err = StoreImageAsset(workspace, targetID, data)
	return err
}

// StoreImageAsset writes an immutable original under the same session-scoped
// media root Python uses. The anchored root rejects traversal and symlinks.
func StoreImageAsset(workspace, sessionID string, data []byte) (string, error) {
	root, err := openMediaHistoryRoot(workspace, sessionID)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if err := root.Mkdir("media", 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	mediaInfo, err := root.Lstat("media")
	if err != nil || !mediaInfo.IsDir() || mediaInfo.Mode()&os.ModeSymlink != 0 {
		return "", ErrPathOutsideRoot
	}
	asset := fmt.Sprintf("%x", sha256.Sum256(data))
	file, err := root.OpenFile("media/"+asset, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		info, statErr := root.Lstat("media/" + asset)
		if statErr != nil || !info.Mode().IsRegular() {
			return "", ErrPathOutsideRoot
		}
		existing, readErr := readRunnerRootFile(root, "media/"+asset)
		if readErr != nil {
			return "", readErr
		}
		if bytes.Equal(existing, data) {
			return asset, nil
		}
		if err = root.Remove("media/" + asset); err != nil {
			return "", err
		}
		file, err = root.OpenFile("media/"+asset, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	}
	if err != nil {
		return "", err
	}
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		_ = root.Remove("media/" + asset)
		return "", err
	}
	return asset, nil
}

// OpenImageAsset uses the same anchored, no-symlink walk as history reads.
func OpenImageAsset(workspace, sessionID, assetID string, variant string) (*os.File, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	if !imageAssetID.MatchString(assetID) {
		return nil, ErrPathOutsideRoot
	}
	root, err := openMediaHistoryRoot(workspace, sessionID)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	name := "media/" + assetID
	if variant == "model-v1" {
		name += ".model-v1"
	}
	if variant == "preview" {
		file, err := root.Open(name + ".preview")
		if err == nil {
			return regularImageFile(file)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	return regularImageFile(file)
}

func regularImageFile(file *os.File) (*os.File, error) {
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		file.Close()
		if err == nil {
			err = ErrPathOutsideRoot
		}
		return nil, err
	}
	return file, nil
}

func openMediaHistoryRoot(workspace, sessionID string) (*os.Root, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return nil, err
	}
	for _, name := range []string{sessionID, ".blade", "history"} {
		info, e := root.Lstat(name)
		if e != nil {
			root.Close()
			return nil, e
		}
		if info.Mode()&os.ModeSymlink != 0 {
			root.Close()
			return nil, ErrSymlink
		}
		child, e := root.OpenRoot(name)
		root.Close()
		if e != nil {
			return nil, e
		}
		root = child
	}
	return root, nil
}

// MigrateImages is an offline operation; HTTP readers must not call it while
// a runner can hold the same sidecar lock for an entire run.
func MigrateImages(workspace, sessionID string, includeSubagents bool) error {
	root, err := openMediaHistoryRoot(workspace, sessionID)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	if err = migrateImageFile(root, "session.jsonl", sessionID); err != nil {
		return err
	}
	if !includeSubagents {
		return nil
	}
	sub, err := root.OpenRoot("subagents")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer sub.Close()
	directory, err := sub.Open(".")
	if err != nil {
		return err
	}
	names, err := directory.Readdirnames(-1)
	directory.Close()
	if err != nil {
		return err
	}
	for _, name := range names {
		if strings.HasPrefix(name, "agent-") && strings.HasSuffix(name, ".jsonl") {
			if err = migrateImageFile(root, "subagents/"+name, sessionID); err != nil {
				return err
			}
		}
	}
	return nil
}

func migrateImageFile(root *os.Root, name, sessionID string) error {
	data, err := readImageHistory(root, name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !hasInlineImages(data, sessionID) {
		return nil
	}
	lockName := filepath.Join(filepath.Dir(name), "."+filepath.Base(name)+".lock")
	lock, err := openImageHistoryLock(root, lockName)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = lockImageHistory(lock); err != nil {
		return err
	}
	data, err = readImageHistory(root, name)
	if err != nil {
		return err
	}
	if !hasInlineImages(data, sessionID) {
		return nil
	}
	updated, err := convertImageHistory(root, data, sessionID)
	if err != nil {
		return err
	}
	if !bytes.Equal(updated, data) {
		return atomicImageWrite(root, name, updated)
	}
	return nil
}

func convertImageHistory(root *os.Root, data []byte, sessionID string) ([]byte, error) {
	var output bytes.Buffer
	changed := false
	for _, line := range bytes.SplitAfter(data, []byte("\n")) {
		if !json.Valid(line) {
			output.Write(line)
			continue
		}
		var value any
		decoder := json.NewDecoder(bytes.NewReader(line))
		decoder.UseNumber()
		if decoder.Decode(&value) != nil {
			output.Write(line)
			continue
		}
		updated, err := externalizeImageValue(root, sessionID, value)
		if err != nil {
			return nil, err
		}
		if updated {
			encoded, err := json.Marshal(value)
			if err != nil {
				return nil, err
			}
			output.Write(encoded)
			output.WriteByte('\n')
			changed = true
		} else {
			output.Write(line)
		}
	}
	if changed {
		return output.Bytes(), nil
	}
	return data, nil
}

func openImageHistoryLock(root *os.Root, name string) (*os.File, error) {
	file, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if errors.Is(err, os.ErrExist) {
		return root.OpenFile(name, os.O_RDWR, 0600)
	}
	return file, err
}

var imageNodeType = regexp.MustCompile(`"type"\s*:\s*"image(?:_url)?"`)

func hasInlineImages(data []byte, sessionID string) bool {
	for _, line := range bytes.Split(data, []byte("\n")) {
		if !imageNodeType.Match(line) {
			continue
		}
		var value any
		if json.Unmarshal(line, &value) == nil && imageValueNeedsMigration(value, sessionID) {
			return true
		}
	}
	return false
}

func imageValueNeedsMigration(value any, sessionID string) bool {
	switch node := value.(type) {
	case []any:
		for _, item := range node {
			if imageValueNeedsMigration(item, sessionID) {
				return true
			}
		}
	case map[string]any:
		if inlineImagePayload(node) != "" {
			return true
		}
		if node["type"] == "image_url" {
			if part, ok := node["image_url"].(map[string]any); ok {
				url, _ := part["url"].(string)
				match := imageAssetURL.FindStringSubmatch(url)
				if len(match) == 3 && match[1] != sessionID {
					return true
				}
			}
		}
		for _, item := range node {
			if imageValueNeedsMigration(item, sessionID) {
				return true
			}
		}
	}
	return false
}

func inlineImagePayload(node map[string]any) string {
	if node["type"] == "image_url" {
		if part, ok := node["image_url"].(map[string]any); ok {
			if url, ok := part["url"].(string); ok && strings.HasPrefix(url, "data:image/") {
				header, body, found := strings.Cut(url, ",")
				if found && strings.Contains(header, ";base64") {
					return body
				}
			}
		}
	} else if node["type"] == "image" {
		if data, ok := node["data"].(string); ok {
			return data
		}
		if source, ok := node["source"].(map[string]any); ok && source["type"] == "base64" {
			data, _ := source["data"].(string)
			return data
		}
	}
	return ""
}

func readImageHistory(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if _, err = regularImageFile(file); err != nil {
		return nil, err
	}
	return io.ReadAll(file)
}
func externalizeImageValue(root *os.Root, sessionID string, value any) (bool, error) {
	changed := false
	switch node := value.(type) {
	case []any:
		for _, item := range node {
			c, e := externalizeImageValue(root, sessionID, item)
			if e != nil {
				return false, e
			}
			changed = changed || c
		}
	case map[string]any:
		payload := inlineImagePayload(node)
		if node["type"] == "image_url" {
			if part, ok := node["image_url"].(map[string]any); ok {
				if url, ok := part["url"].(string); ok {
					match := imageAssetURL.FindStringSubmatch(url)
					if len(match) == 3 && match[1] != sessionID {
						if _, err := root.Stat("media/" + match[2]); err == nil {
							part["url"] = "/api/sessions/" + sessionID + "/media/" + match[2]
							return true, nil
						}
					}
				}
			}
		}
		if payload != "" {
			raw, err := base64.StdEncoding.DecodeString(payload)
			if err != nil {
				return false, fmt.Errorf("invalid historical image: %w", err)
			}
			digest := sha256.Sum256(raw)
			asset := hex.EncodeToString(digest[:])
			if err = root.Mkdir("media", 0700); err != nil && !errors.Is(err, os.ErrExist) {
				return false, err
			}
			if _, err = root.Stat("media/" + asset); errors.Is(err, os.ErrNotExist) {
				if err = atomicImageWrite(root, "media/"+asset, raw); err != nil {
					return false, err
				}
			} else if err != nil {
				return false, err
			}
			part := map[string]any{"url": "/api/sessions/" + sessionID + "/media/" + asset}
			if old, ok := node["image_url"].(map[string]any); ok {
				if detail, ok := old["detail"]; ok {
					part["detail"] = detail
				}
			}
			for _, key := range []string{"source", "data", "mimeType", "mime_type"} {
				delete(node, key)
			}
			node["type"] = "image_url"
			node["image_url"] = part
			return true, nil
		}
		for _, item := range node {
			c, e := externalizeImageValue(root, sessionID, item)
			if e != nil {
				return false, e
			}
			changed = changed || c
		}
		if exposeUserImageReferences(node) {
			changed = true
		}
	}
	return changed, nil
}
func atomicImageWrite(root *os.Root, name string, data []byte) error {
	return atomicImageWriteTo(root, name, func(dst io.Writer) error {
		_, err := io.Copy(dst, bytes.NewReader(data))
		return err
	})
}

func atomicImageWriteTo(root *os.Root, name string, write func(io.Writer) error) error {
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		return err
	}
	temp := filepath.Join(filepath.Dir(name), ".image-"+hex.EncodeToString(random)+".tmp")
	file, err := root.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temp)
	if err = write(file); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return renameImageFile(root, temp, name)
}

func exposeUserImageReferences(node map[string]any) bool {
	if node["role"] != "user" {
		return false
	}
	runtime, hasRuntime := node["_runtime_content"]
	if !hasRuntime {
		runtime = node["content"]
	}
	parts, ok := runtime.([]any)
	if !ok {
		return false
	}
	changed := false
	var images []map[string]any
	var paths []string
	seenPaths := map[string]bool{}
	for _, part := range parts {
		p, ok := part.(map[string]any)
		if !ok {
			continue
		}
		if p["type"] == "image_url" {
			if img, ok := p["image_url"].(map[string]any); ok {
				images = append(images, img)
			}
		}
		if p["type"] == "text" {
			text, _ := p["text"].(string)
			for _, match := range imageAttachmentPaths.FindAllStringSubmatch(text, -1) {
				path := match[2]
				if path == "" {
					path = match[1]
				}
				path = strings.TrimSpace(path)
				switch strings.ToLower(filepath.Ext(path)) {
				case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp":
					if !seenPaths[path] {
						paths = append(paths, path)
						seenPaths[path] = true
					}
				}
			}
		}
	}
	if len(paths) == len(images) {
		for index, img := range images {
			if _, ok := img["source_path"]; !ok {
				img["source_path"] = paths[index]
				changed = true
			}
		}
	}
	for _, field := range []string{"content", "_display_content"} {
		display, exists := node[field]
		if !exists || (field == "content" && !hasRuntime) {
			continue
		}
		visible, ok := display.([]any)
		if !ok {
			visible = []any{map[string]any{"type": "text", "text": display}}
		}
		urls := map[string]bool{}
		for _, part := range visible {
			if p, ok := part.(map[string]any); ok {
				if img, ok := p["image_url"].(map[string]any); ok {
					if url, ok := img["url"].(string); ok {
						urls[url] = true
					}
				}
			}
		}
		added := false
		for _, part := range parts {
			p, ok := part.(map[string]any)
			if !ok || p["type"] != "image_url" {
				continue
			}
			img, ok := p["image_url"].(map[string]any)
			if !ok {
				continue
			}
			url, _ := img["url"].(string)
			if !urls[url] {
				visible = append(visible, p)
				urls[url] = true
				added = true
			}
		}
		if added {
			node[field] = visible
			changed = true
		}
	}
	return changed
}

var imageAttachmentPaths = regexp.MustCompile(`\[附件:\s*([^\]]+)\](?:\s*已上传到工作区路径:\s*([^\r\n]+))?`)

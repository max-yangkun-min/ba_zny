package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

// FileOpener declares a package-owned MCP App for an existing session file.
type FileOpener struct {
	ID         string   `json:"id"`
	Label      string   `json:"label"`
	Extensions []string `json:"extensions"`
	Server     string   `json:"server"`
	Resource   string   `json:"resource"`
	Default    bool     `json:"default,omitempty"`
}

var openerID = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)

func parseFileOpeners(raw any, servers map[string]ServerDefinition) []FileOpener {
	result := []FileOpener{}
	entries, _ := raw.([]any)
	seen := map[string]bool{}
	for _, entry := range entries {
		if fields, ok := entry.(map[string]any); ok {
			if value, exists := fields["default"]; exists {
				if _, valid := value.(bool); !valid {
					continue
				}
			}
		}
		data, err := json.Marshal(entry)
		var value FileOpener
		if err != nil || json.Unmarshal(data, &value) != nil || !openerID.MatchString(value.ID) || seen[value.ID] || strings.TrimSpace(value.Label) == "" || utf8.RuneCountInString(value.Label) > 20 || !strings.HasPrefix(value.Resource, "ui://") || len(value.Extensions) < 1 || len(value.Extensions) > 16 {
			continue
		}
		if _, ok := servers[value.Server]; !ok {
			continue
		}
		valid := true
		for _, extension := range value.Extensions {
			valid = valid && strings.HasPrefix(extension, ".") && strings.ToLower(extension) == extension
		}
		if !valid {
			continue
		}
		seen[value.ID] = true
		result = append(result, value)
		if len(result) == 8 {
			break
		}
	}
	return result
}

// ErrPluginNotEnabled lets the file panel offer the existing activation flow.
var ErrPluginNotEnabled = errors.New("插件未在本对话启用")

// ResolveFileOpener uses the current owner's package cache without Python IO.
func (s *Store) ResolveFileOpener(ctx context.Context, id Identity, plugin, opener string) (FileOpener, error) {
	org, selected, err := s.owner(ctx, id)
	if err != nil {
		return FileOpener{}, err
	}
	enabled := false
	for _, name := range selected {
		enabled = enabled || name == plugin
	}
	if !enabled {
		return FileOpener{}, ErrPluginNotEnabled
	}
	_, _, pkg, err := s.PackageFor(ctx, id.UserID, org, plugin)
	if err != nil {
		return FileOpener{}, err
	}
	for _, value := range pkg.FileOpeners {
		if value.ID == opener {
			return value, nil
		}
	}
	return FileOpener{}, errors.New("文件打开方式不存在")
}

package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

var createPluginName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

func (h *createSessionHandler) defaultActivation(ctx context.Context, user string, request createSessionRequest) (bool, []string, error) {
	enabled, disabled := make(map[string]bool), make(map[string]bool)
	for _, selection := range []struct {
		names []string
		set   map[string]bool
	}{{request.EnabledPlugins, enabled}, {request.DisabledPlugins, disabled}} {
		for _, name := range selection.names {
			if !createPluginName.MatchString(name) || strings.Contains(name, "..") {
				return false, nil, createError(422, "无效的插件名称")
			}
			selection.set[name] = true
		}
	}
	connectors := []string{}
	for name := range enabled {
		if !disabled[name] && (strings.HasPrefix(name, "connector.builtin.") || strings.HasPrefix(name, "connector.personal.")) {
			connectors = append(connectors, name)
		}
	}
	slices.Sort(connectors)
	if request.Anonymous {
		return false, connectors, nil
	}
	if len(enabled)+len(disabled)+len(request.ExcludedComputers) != 0 {
		return true, connectors, nil
	}
	rows, err := h.store.db.QueryContext(ctx, `SELECT plugin_id, package_root FROM plugin_installation
		WHERE org_id=COALESCE((SELECT org_id FROM users WHERE id=$1), '') AND owner_id=$1
			AND package_root IS NOT NULL AND package_root<>''`, user)
	if err != nil {
		return false, nil, err
	}
	type installedPlugin struct{ name, root string }
	var installed []installedPlugin
	for rows.Next() {
		var plugin installedPlugin
		if err := rows.Scan(&plugin.name, &plugin.root); err != nil {
			rows.Close()
			return false, nil, err
		}
		installed = append(installed, plugin)
	}
	err = rows.Err()
	rows.Close()
	if err != nil || len(installed) == 0 {
		return false, connectors, err
	}
	for _, plugin := range installed {
		if _, builtin := h.builtinPlugins[plugin.name]; !builtin && pluginDefaultsEnabled(plugin.root) {
			return true, connectors, nil
		}
	}
	return false, connectors, nil
}

func pluginDefaultsEnabled(root string) bool {
	const manifestLimit = 256 * 1024
	name := filepath.Join(root, "plugin.json")
	fd, err := unix.Open(name, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > manifestLimit {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(f, manifestLimit+1))
	if err != nil || len(data) > manifestLimit {
		return false
	}
	var manifest struct {
		Extensions map[string]json.RawMessage `json:"extensions"`
	}
	if json.Unmarshal(data, &manifest) != nil {
		return false
	}
	var metadata struct {
		Default bool `json:"default_enabled"`
	}
	return json.Unmarshal(manifest.Extensions["cn.com.bladeai.agent"], &metadata) == nil && metadata.Default
}

func loadCreateBuiltinPlugins(repo string) (map[string]string, error) {
	data, err := os.ReadFile(filepath.Join(repo, "builtin", "plugins", "packages.json"))
	if err != nil {
		return nil, err
	}
	result := make(map[string]string)
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, errors.New("invalid builtin plugin declarations")
	}
	return result, nil
}

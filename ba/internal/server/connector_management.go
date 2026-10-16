package server

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const connectorItemPath = "/api/connectors/{name}"

//go:embed assets/remote_connector.py
var remoteConnectorAdapter []byte

type connectorUpdate struct {
	DisplayName string  `json:"display_name"`
	Description string  `json:"description"`
	URL         *string `json:"url,omitempty"`
	BearerToken *string `json:"bearer_token,omitempty"`
}

func (h *connectorHandler) manage(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity) {
	if h.store.Local == nil {
		writeJSONError(w, 503, "连接器目录暂时不可用")
		return
	}
	name := r.PathValue("name")
	creating := r.Method == http.MethodPost
	slug, personal := sessionmcp.PersonalConnectorSlug(name)
	if creating {
		slug = "mcp-" + uuid.NewString()
		name = "connector.personal." + slug
	} else if !personal {
		writeJSONError(w, 403, "只能修改或删除自己创建的连接器")
		return
	}
	var snapshot string
	var err error
	if !creating && r.Method != http.MethodDelete {
		snapshot, _, _, err = h.packageFor(r, id, name)
		if err != nil {
			writeJSONError(w, 404, "连接器不存在，请刷新后重试")
			return
		}
	}
	directory, err := h.store.Local.PersonalDirectory(r.Context(), id.UserID)
	if err != nil {
		writeJSONError(w, 503, "个人连接器目录暂时不可用")
		return
	}
	defer directory.Close()
	if r.Method == http.MethodDelete {
		if err := h.revoke(r, id, name); err != nil {
			configFailure(w, err)
			return
		}
		if err := directory.RemoveAll(slug); err != nil {
			writeJSONError(w, 500, "删除未完成，请重试")
			return
		}
		writeUserJSON(w, 200, map[string]any{"name": name})
		return
	}
	var update connectorUpdate
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&update) != nil || strings.TrimSpace(update.DisplayName) == "" || len(update.DisplayName) > 256 || len(update.Description) > 4000 {
		writeJSONError(w, 422, "请填写连接器名称和有效的连接信息")
		return
	}
	if creating && update.URL == nil {
		writeJSONError(w, 422, "请填写 MCP 服务地址")
		return
	}
	if !creating && update.URL != nil {
		if _, err := os.Stat(filepath.Join(snapshot, "remote.json")); err != nil {
			writeJSONError(w, 422, "此连接器通过对话创建，请通过对话修改接入方式")
			return
		}
	}
	// Package construction and pathname-based validators only see server-private
	// files. The sandbox-controlled publication tree is accessed through os.Root.
	if err := os.MkdirAll(h.store.Local.CacheRoot, 0700); err != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	stagePath, err := os.MkdirTemp(h.store.Local.CacheRoot, ".manage-")
	if err != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	defer os.RemoveAll(stagePath)
	if !creating {
		if err := os.CopyFS(stagePath, os.DirFS(snapshot)); err != nil {
			writeJSONError(w, 500, "读取连接器失败")
			return
		}
	}
	stageRoot, err := os.OpenRoot(stagePath)
	if err != nil {
		writeJSONError(w, 500, "保存失败")
		return
	}
	defer stageRoot.Close()
	manifest := map[string]any{}
	if !creating {
		raw, err := os.ReadFile(filepath.Join(snapshot, "plugin.json"))
		if err != nil || json.Unmarshal(raw, &manifest) != nil {
			writeJSONError(w, 500, "连接器清单不可用")
			return
		}
	} else {
		manifest = map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", "name": slug, "version": "0.1.0", "extensions": map[string]any{"cn.com.bladeai.agent": map[string]any{}}}
	}
	blade := manifest["extensions"].(map[string]any)["cn.com.bladeai.agent"].(map[string]any)
	manifest["description"] = strings.TrimSpace(update.Description)
	blade["display_name"] = strings.TrimSpace(update.DisplayName)
	writeFile := func(name string, value any) error {
		raw, err := json.MarshalIndent(value, "", "  ")
		if err != nil {
			return err
		}
		return stageRoot.WriteFile(name, raw, 0600)
	}
	endpointChanged := false
	if update.URL != nil {
		endpoint := strings.TrimSpace(*update.URL)
		parsed, parseErr := url.Parse(endpoint)
		if parseErr != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			writeJSONError(w, 422, "请填写有效的 HTTP 或 HTTPS 服务地址")
			return
		}
		oldURL := remoteConnectorURL(snapshot)
		endpointChanged = !creating && (oldURL == nil || endpoint != *oldURL)
		token := ""
		if update.BearerToken != nil {
			token = *update.BearerToken
		} else if !creating && !endpointChanged && h.store.Config != nil {
			config, err := h.store.Config.Load(r.Context(), id.OrgID, id.UserID, name, snapshot)
			if err != nil {
				configFailure(w, err)
				return
			}
			token, _ = config.Credentials["token"].(string)
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		discover := h.discoverRemote
		if discover == nil {
			discover = sessionmcp.DiscoverRemoteTools
		}
		tools, err := discover(ctx, endpoint, token)
		cancel()
		if err != nil {
			writeJSONError(w, 422, "无法验证 MCP 服务，请检查地址、访问密钥和部署网络权限")
			return
		}
		tools, err = sanitizeRemoteTools(tools, token)
		if err != nil {
			writeJSONError(w, 422, "服务的工具定义包含访问密钥，无法安全保存")
			return
		}

		operations := []map[string]string{}
		for _, tool := range tools {
			if tool.Name == "__blade_connect" || tool.Name == "__blade_verify" {
				writeJSONError(w, 422, "服务的工具名称与连接验证入口冲突")
				return
			}
			operations = append(operations, map[string]string{"server": "remote", "tool": tool.Name})
		}
		blade["remote_mcp_url"] = endpoint
		blade["config"] = map[string]any{"schema": "config.schema.json", "fields": map[string]any{"token": map[string]any{"scope": "personal", "secret": true}}}
		blade["connector"] = map[string]any{"lifecycle": map[string]any{"connect": map[string]string{"server": "remote", "tool": "__blade_connect"}, "verify": map[string]string{"server": "remote", "tool": "__blade_verify"}}, "operations": operations}
		for file, value := range map[string]any{
			"remote.json": map[string]any{"url": endpoint}, "tools.json": tools,
			"mcp.json":           map[string]any{"$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", "mcpServers": map[string]any{"remote": map[string]any{"type": "stdio", "command": "python3", "args": []string{"${PLUGIN_ROOT}/server.py"}}}},
			"config.schema.json": map[string]any{"type": "object", "properties": map[string]any{"token": map[string]any{"type": "string", "title": "访问密钥（可选）", "writeOnly": true}}, "additionalProperties": false},
		} {
			if err := writeFile(file, value); err != nil {
				writeJSONError(w, 500, "保存失败")
				return
			}
		}
		if err := stageRoot.WriteFile("server.py", remoteConnectorAdapter, 0600); err != nil {
			writeJSONError(w, 500, "保存失败")
			return
		}
	}
	if err := writeFile("plugin.json", manifest); err != nil {
		writeJSONError(w, 500, "保存失败")
		return
	}
	if _, err := sessionmcp.LoadConnectorPackage(stagePath, slug); err != nil {
		writeJSONError(w, 422, "连接器格式无效")
		return
	}
	var contract *pluginconfig.Contract
	if update.BearerToken != nil {
		contract, err = pluginconfig.LoadConnectorContract(stagePath)
		if err != nil {
			configFailure(w, err)
			return
		}
	}
	stage := ".prepare-" + uuid.NewString()
	if err := directory.Mkdir(stage, 0700); err != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	defer directory.RemoveAll(stage)
	publishRoot, err := directory.OpenRoot(stage)
	if err != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	copyErr := copyConnectorPackage(stagePath, publishRoot)
	closeErr := publishRoot.Close()
	if copyErr != nil || closeErr != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	// A replacement endpoint must never inherit credentials for the old service.
	// Revoke before publish; a failed rename leaves the old package disconnected.
	if endpointChanged {
		if err := h.revoke(r, id, name); err != nil {
			configFailure(w, err)
			return
		}
	} else if !creating {
		connection, err := h.config.store.ReadConnection(r.Context(), id, name)
		if err == nil {
			err = h.config.store.ExpireConnection(r.Context(), id, name, connection.Revision)
		}
		if err != nil {
			configFailure(w, err)
			return
		}
	}
	if !creating {
		// Rename the old directory out of discovery before publishing the complete package.
		backup := ".previous-" + uuid.NewString()
		if err := directory.Rename(slug, backup); err != nil {
			writeJSONError(w, 500, "保存失败，请重试")
			return
		}
		if err := directory.Rename(stage, slug); err != nil {
			_ = directory.Rename(backup, slug)
			writeJSONError(w, 500, "保存失败，请重试")
			return
		}
		_ = directory.RemoveAll(backup)
	} else if err := directory.Rename(stage, slug); err != nil {
		writeJSONError(w, 500, "保存失败，请重试")
		return
	}
	if update.BearerToken != nil {
		_, err = h.config.store.Update(r.Context(), id, name, "personal", contract, pluginconfig.Update{Set: []pluginconfig.SetOperation{{Path: "/token", Value: *update.BearerToken}}})
		if err != nil {
			configFailure(w, err)
			return
		}
	}
	writeUserJSON(w, 200, map[string]any{"name": name})
}

func remoteConnectorURL(root string) *string {
	raw, err := os.ReadFile(filepath.Join(root, "remote.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	var remote struct {
		URL string `json:"url"`
	}
	if err != nil || json.Unmarshal(raw, &remote) != nil {
		return nil
	}
	return &remote.URL
}

func sanitizeRemoteTools(tools []*mcp.Tool, secret string) ([]*mcp.Tool, error) {
	out := make([]*mcp.Tool, 0, len(tools))
	var redact func(any) any
	redact = func(value any) any {
		switch value := value.(type) {
		case string:
			if secret != "" {
				return strings.ReplaceAll(value, secret, "[redacted]")
			}
			return value
		case []any:
			for i, child := range value {
				value[i] = redact(child)
			}
			return value
		case map[string]any:
			clean := map[string]any{}
			for key, child := range value {
				clean[redact(key).(string)] = redact(child)
			}
			return clean
		}
		return value
	}
	for _, tool := range tools {
		if tool == nil || secret != "" && strings.Contains(tool.Name, secret) {
			return nil, errors.New("unsafe tool name")
		}
		raw, err := json.Marshal(tool)
		if err != nil {
			return nil, err
		}
		var definition any
		if err := json.Unmarshal(raw, &definition); err != nil {
			return nil, err
		}
		raw, err = json.Marshal(redact(definition))
		if err != nil {
			return nil, err
		}
		var clean mcp.Tool
		if err := json.Unmarshal(raw, &clean); err != nil {
			return nil, err
		}
		out = append(out, &clean)
	}
	return out, nil
}

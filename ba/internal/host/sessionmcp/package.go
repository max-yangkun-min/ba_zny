package sessionmcp

import (
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"github.com/google/jsonschema-go/jsonschema"
)

//go:embed schemas/mcp.schema.json
var mcpSchema []byte

//go:embed schemas/plugin.schema.json
var pluginSchema []byte

var packageName = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$`)

type ServerDefinition struct {
	Type    string            `json:"type"`
	URL     string            `json:"url,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Command string            `json:"command,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	CWD     string            `json:"cwd,omitempty"`
	Hosted  *HostedCommand    `json:"hosted,omitempty"`
}
type HostedCommand struct {
	Command string   `json:"command"`
	Args    []string `json:"args,omitempty"`
	CWD     string   `json:"cwd,omitempty"`
}
type Package struct {
	Name, Description   string
	DisplayName, Icon   string
	DefaultEnabled      bool
	FileOpeners         []FileOpener
	Mentions, Context   *EntityTool
	Evidence            []EntityTool
	Servers             map[string]ServerDefinition
	Errors              map[string]string
	Guide               *ConnectorGuide
	Connector           *ConnectorDefinition
	RemoteEndpoint      string
	AuthorizationDigest string
}

func readPackageJSON(root *os.Root, name string, out any) error {
	file, err := root.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 512<<10 {
		return errors.New("插件文件不可用或超过上限")
	}
	return json.NewDecoder(io.LimitReader(file, 512<<10)).Decode(out)
}
func validPackageName(name string) bool {
	return len(name) <= 64 && packageName.MatchString(name) && !strings.Contains(name, "--") && !strings.Contains(name, "..")
}

// LoadPackage reads only the server-owned immutable cache. Broken server
// entries stay local errors; unknown extension namespaces have no semantics.
func LoadPackage(path, expected string) (*Package, error) {
	return loadPackage(path, expected, false)
}

// LoadConnectorPackage opts into connector semantics only for independent local
// sources. Store plugins keep ignoring the newly introduced extension contract.
func LoadConnectorPackage(path, expected string) (*Package, error) {
	pkg, err := loadPackage(path, expected, true)
	if err == nil && pkg.Connector == nil {
		return nil, errors.New("连接器包缺少连接声明")
	}
	if err == nil {
		pkg.AuthorizationDigest, err = connectorAuthorizationDigest(path, pkg)
	}
	return pkg, err
}

func loadPackage(path, expected string, connector bool) (*Package, error) {
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	var manifest map[string]any
	if err := readPackageJSON(root, "plugin.json", &manifest); err != nil {
		return nil, err
	}
	if manifest["$schema"] != "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" || manifest["name"] != expected || !validPackageName(expected) {
		return nil, errors.New("插件清单格式无效")
	}
	var manifestSchema map[string]any
	_ = json.Unmarshal(pluginSchema, &manifestSchema)
	properties := manifestSchema["properties"].(map[string]any)
	delete(properties["name"].(map[string]any), "pattern")
	recognized := make(map[string]any)
	for key, value := range manifest {
		if _, known := properties[key]; known {
			recognized[key] = value
		}
	}
	if _, ok := recognized["extensions"].(map[string]any); !ok {
		delete(recognized, "extensions")
	}
	schemaBytes, _ := json.Marshal(manifestSchema)
	var manifestValidator jsonschema.Schema
	if json.Unmarshal(schemaBytes, &manifestValidator) != nil {
		return nil, errors.New("插件规范不可用")
	}
	resolved, err := manifestValidator.Resolve(nil)
	if err != nil || resolved.Validate(recognized) != nil {
		return nil, errors.New("插件清单格式无效")
	}
	out := &Package{Name: expected, Servers: map[string]ServerDefinition{}, Errors: map[string]string{}}
	out.Description, _ = manifest["description"].(string)
	extensions, _ := manifest["extensions"].(map[string]any)
	blade, _ := extensions["cn.com.bladeai.agent"].(map[string]any)
	out.DisplayName, _ = blade["display_name"].(string)
	out.Icon, _ = blade["icon"].(string)
	out.DefaultEnabled, _ = blade["default_enabled"].(bool)
	if remote, exists := blade["remote_mcp_url"]; connector && exists {
		endpoint, ok := remote.(string)
		if !ok {
			return nil, errors.New("远程 MCP 地址无效")
		}
		if _, err := newPinnedTransport(source{URL: endpoint}, 4<<20); err != nil {
			return nil, err
		}
		out.RemoteEndpoint = endpoint
	}

	if raw, exists := blade["connector"]; connector && exists {
		out.Connector, err = parseConnector(raw)
		if err != nil {
			return nil, err
		}
	}
	out.Mentions = entityTool(blade["mentions"])
	out.Context = entityTool(blade["context"])
	if presentation, ok := blade["result_presentation"].(map[string]any); ok {
		raw, _ := json.Marshal(presentation["evidence"])
		_ = json.Unmarshal(raw, &out.Evidence)
	}
	if len(out.Description) > 4000 {
		return nil, errors.New("插件简介超过上限")
	}
	var data map[string]json.RawMessage
	if err := readPackageJSON(root, "mcp.json", &data); errors.Is(err, os.ErrNotExist) {
		if out.Connector != nil {
			return nil, errors.New("连接器缺少 mcp.json 执行入口")
		}
		return out, nil
	} else if err != nil {
		return nil, err
	}
	var schemaID string
	_ = json.Unmarshal(data["$schema"], &schemaID)
	var servers map[string]json.RawMessage
	if schemaID != "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json" || len(data) != 2 || json.Unmarshal(data["mcpServers"], &servers) != nil || servers == nil {
		return nil, errors.New("MCP 清单格式无效")
	}
	var definition map[string]any
	_ = json.Unmarshal(mcpSchema, &definition)
	selected, _ := json.Marshal(map[string]any{"$ref": "#/$defs/server", "$defs": definition["$defs"]})
	var schema jsonschema.Schema
	if err := json.Unmarshal(selected, &schema); err != nil {
		return nil, err
	}
	validator, err := schema.Resolve(&jsonschema.ResolveOptions{Loader: func(*url.URL) (*jsonschema.Schema, error) { return nil, errors.New("只支持包内 schema") }})
	if err != nil {
		return nil, err
	}
	extensions, _ = manifest["extensions"].(map[string]any)
	blade, _ = extensions["cn.com.bladeai.agent"].(map[string]any)
	hosted, _ := blade["hosted_servers"].(map[string]any)
	for name, raw := range servers {
		var input any
		_ = json.Unmarshal(raw, &input)
		var server ServerDefinition
		// Native servers are admitted only for an explicitly registered built-in
		// package below; user packages cannot select arbitrary server code.
		var native ServerDefinition
		_ = json.Unmarshal(raw, &native)
		if connector && BuiltinConnectorAllowsServer("builtin", expected, name) && native.Type == "builtin" && native.URL == "" && native.Command == "" {
			out.Servers[name] = ServerDefinition{Type: "builtin"}
			continue
		}
		if name == "" || len(name) > 128 || strings.ContainsAny(name, "/:\\") || validator.Validate(input) != nil || json.Unmarshal(raw, &server) != nil {
			out.Errors[name] = "MCP 服务配置无效"
			continue
		}
		if server.Type == "stdio" {
			if err := validateStdioFields(server); err != nil {
				out.Errors[name] = err.Error()
				continue
			}
			if err := validateCommand(root, server.Command, server.CWD); err != nil {
				out.Errors[name] = err.Error()
				continue
			}
		} else {
			endpoint, err := url.Parse(server.URL)
			if err != nil || strings.IndexFunc(server.URL, unicode.IsSpace) >= 0 || strings.Contains(server.URL, "#") || endpoint.Hostname() == "" || (endpoint.Scheme != "http" && endpoint.Scheme != "https") || endpoint.User != nil || endpoint.Fragment != "" || strings.Contains(server.URL, "${") {
				out.Errors[name] = "MCP 服务地址无效"
				continue
			}
			if err := validateHeaders(server.Headers); err != nil {
				out.Errors[name] = err.Error()
				continue
			}
			if entry, exists := hosted[name]; exists {
				encoded, _ := json.Marshal(entry)
				var command HostedCommand
				if server.Type != "streamable-http" || json.Unmarshal(encoded, &command) != nil || validateCommand(root, command.Command, command.CWD) != nil || !(endpoint.Hostname() == "127.0.0.1" || endpoint.Hostname() == "::1" || endpoint.Hostname() == "localhost") || endpoint.Port() == "" {
					out.Errors[name] = "托管服务启动声明无效"
					continue
				}
				server.Hosted = &command
			}
		}
		out.Servers[name] = server
	}
	out.FileOpeners = parseFileOpeners(blade["file_openers"], out.Servers)
	if out.Connector != nil {
		if out.Connector.Guide != "" {
			out.Guide, err = loadConnectorGuide(root, out.Connector.Guide)
			if err != nil {
				return nil, err
			}
		}
		if err := out.Connector.validate(out.Servers); err != nil {
			return nil, err
		}
	}
	return out, nil
}
func validateCommand(root *os.Root, command, cwd string) error {
	if command == "" || strings.ContainsAny(command, " \t\r\n\x00") {
		return errors.New("插件启动命令无效")
	}
	if strings.HasPrefix(command, "./") {
		file, err := root.Open(command)
		if err != nil {
			return errors.New("插件启动文件超出包目录或不存在")
		}
		info, err := file.Stat()
		file.Close()
		if err != nil || !info.Mode().IsRegular() {
			return errors.New("插件启动文件无效")
		}
	} else if strings.ContainsAny(command, "/\\") || strings.Contains(command, "${") || command == "." || command == ".." {
		return errors.New("插件启动命令无效")
	}
	if cwd == "" || cwd == "${PLUGIN_ROOT}" || cwd == "${PLUGIN_DATA}" {
		return nil
	}
	if strings.HasPrefix(cwd, "${PLUGIN_DATA}/") {
		suffix := strings.TrimPrefix(cwd, "${PLUGIN_DATA}/")
		if filepath.IsAbs(suffix) || filepath.Clean(suffix) == ".." || strings.HasPrefix(filepath.Clean(suffix), "../") {
			return errors.New("插件工作目录超出数据目录")
		}
		return nil
	}
	path := cwd
	if strings.HasPrefix(path, "${PLUGIN_ROOT}/") {
		path = "./" + strings.TrimPrefix(path, "${PLUGIN_ROOT}/")
	}
	if !strings.HasPrefix(path, "./") {
		return errors.New("插件工作目录无效")
	}
	directory, err := root.OpenRoot(path)
	if err != nil {
		return errors.New("插件工作目录超出包目录或不存在")
	}
	return directory.Close()
}

var headerName = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")

func validateHeaders(headers map[string]string) error {
	seen := map[string]bool{}
	for name, value := range headers {
		normalized := strings.ToLower(name)
		if !headerName.MatchString(name) || seen[normalized] {
			return errors.New("HTTP header 名称无效或重复")
		}
		seen[normalized] = true
		for _, char := range value {
			if char < 32 && char != '\t' || char == 127 || char > 255 {
				return errors.New("HTTP header 值无效")
			}
		}
	}
	return nil
}
func validateStdioFields(server ServerDefinition) error {
	for name, value := range server.Env {
		if name == "PLUGIN_ROOT" || name == "PLUGIN_DATA" || name == "WORKSPACE_DIR" || name == "" || strings.ContainsAny(name, "=\x00") || strings.ContainsRune(value, 0) {
			return errors.New("插件环境变量无效或覆盖运行环境")
		}
	}
	for _, arg := range server.Args {
		if strings.ContainsRune(arg, 0) {
			return errors.New("插件参数含空字符")
		}
	}
	return nil
}

package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"path"
)

type pluginDispatchHandler struct {
	DB          *sql.DB
	Postgres    bool
	Dispatcher  *sessionmcp.Dispatcher
	Store       *sessionmcp.Store
	Identity    consoleIdentity
	Notify      func()
	PackSources func(context.Context, string, bool) ([]lazytools.Source, error)
}
type pluginRequest struct {
	Invocation      sessionmcp.Invocation  `json:"invocation,omitempty"`
	PluginSelection []string               `json:"plugin_selection,omitempty"`
	SessionID       string                 `json:"session_id"`
	Source          string                 `json:"source"`
	Tool            string                 `json:"tool"`
	Arguments       map[string]any         `json:"arguments"`
	Refs            []sessionmcp.EntityRef `json:"refs,omitempty"`
	Files           sessionmcp.FileRequest `json:"files,omitempty"`
}

func (h *pluginDispatchHandler) owner(ctx context.Context, session string) (sessionmcp.Identity, error) {
	if strings.HasPrefix(session, "user:") {
		return sessionmcp.Identity{UserID: strings.TrimPrefix(session, "user:"), SessionID: session}, nil
	}
	var owner sql.NullString
	err := h.DB.QueryRowContext(ctx, `SELECT user_id FROM sessions WHERE id=`+sqlBind(h.Postgres, 1), session).Scan(&owner)
	if err != nil || !owner.Valid || owner.String == "" {
		return sessionmcp.Identity{}, errors.New("会话身份不可用")
	}
	return sessionmcp.Identity{UserID: owner.String, SessionID: session}, nil
}
func (h *pluginDispatchHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var input pluginRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil {
		writeJSONError(w, 400, "插件请求格式无效")
		return
	}
	purpose := sessionmcp.AgentPurpose
	if h.Identity != nil {
		user, _, err := h.Identity(r.Context(), r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		input.SessionID = r.PathValue("session_id")
		if input.SessionID == "" && r.PathValue("operation") == "mentions" {
			input.SessionID = "user:" + user
		}
		identity, err := h.owner(r.Context(), input.SessionID)
		if err != nil || identity.UserID != user {
			writeJSONError(w, 403, "无权使用此会话的插件")
			return
		}
		purpose = sessionmcp.WebPurpose
	}
	identity, err := h.owner(r.Context(), input.SessionID)
	if err != nil {
		writeJSONError(w, 403, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), sessionmcp.RequestTimeout(r.PathValue("operation")))
	defer cancel()
	ctx = sessionmcp.WithFileRequest(ctx, input.Files)
	if h.Identity == nil {
		ctx = sessionmcp.WithInvocation(ctx, input.Invocation)
	}
	var output any
	switch r.PathValue("operation") {
	case "mentions":
		if identity.SessionID == "user:"+identity.UserID {
			ctx = sessionmcp.WithPendingPluginSelection(ctx, input.PluginSelection)
		}
		query, _ := input.Arguments["query"].(string)
		cursor, _ := input.Arguments["cursor"].(string)
		output, err = h.Dispatcher.Mentions(ctx, identity, query, cursor)
	case "context":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Dispatcher.EntityContext(ctx, identity, input.Refs)
	case "prepare-catalog":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		err = h.Dispatcher.PreparePluginCatalog(ctx, identity, input.Source)
		output = map[string]bool{"ok": err == nil}
	case "session-tools":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Store.SessionTools(ctx, identity)
	case "search-catalog":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Dispatcher.SearchCatalog(ctx, identity)
		if err == nil && h.PackSources != nil {
			var sources []lazytools.Source
			sources, err = h.PackSources(ctx, identity.UserID, true)
			if err == nil {
				output = append(output.([]lazytools.Source), sources...)
			}
		}
	case "catalog-context":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Dispatcher.ContextCatalog(ctx, identity)
		if err == nil && h.PackSources != nil {
			var sources []lazytools.Source
			sources, err = h.PackSources(ctx, identity.UserID, false)
			if err == nil {
				output = append(output.([]lazytools.Source), sources...)
			}
		}
	case "connector-catalog":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Store.ConnectedConnectors(ctx, identity)
	case "list":
		output, err = h.Dispatcher.List(ctx, identity)
	case "inspect":
		output, err = h.Dispatcher.Inspect(ctx, identity, input.Source, purpose)
	case "code-run":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		output, err = h.Dispatcher.RunProgram(ctx, identity, input.Source, input.Tool, input.Arguments)
	case "run":
		output, err = h.Dispatcher.Run(ctx, identity, input.Source, input.Tool, input.Arguments, purpose, h.Store.Workspace)
	case "app-inspect":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		input.Source, err = h.Store.ResolveAppSource(ctx, identity, input.Source)
		if err == nil {
			output, err = h.Dispatcher.Inspect(ctx, identity, input.Source, sessionmcp.AppWebPurpose)
		}
	case "app-run":
		if h.Identity != nil {
			writeJSONError(w, 404, "插件操作不存在")
			return
		}
		input.Source, err = h.Store.ResolveAppSource(ctx, identity, input.Source)
		if err == nil {
			output, err = h.Dispatcher.DispatchForApp(ctx, identity, input.Source, input.Tool, input.Arguments, sessionmcp.AppWebPurpose)
		}
	default:
		writeJSONError(w, 404, "插件操作不存在")
		return
	}
	if err != nil {
		writeJSONError(w, 502, err.Error())
		return
	}
	writeUserJSON(w, 200, output)
}
func (h *pluginDispatchHandler) publish(w http.ResponseWriter, r *http.Request) {
	var input struct {
		SessionID string                        `json:"session_id"`
		Installed []sessionmcp.InstalledPackage `json:"installed"`
		Plugin    string                        `json:"plugin"`
		Digest    string                        `json:"digest"`
		Package   string                        `json:"package"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil || input.SessionID == "" {
		writeJSONError(w, 400, "插件安装记录无效")
		return
	}
	var err error
	if input.Plugin != "" {
		err = h.Store.PublishPackage(r.Context(), input.SessionID, input.Plugin, input.Digest, input.Package)
	} else {
		err = h.Store.PublishInstalled(r.Context(), input.SessionID, input.Installed)
	}
	if err != nil {
		writeJSONError(w, 409, "插件安装状态变化或暂不可用，请重试")
		return
	}
	if h.Notify != nil {
		h.Notify()
	}
	writeUserJSON(w, 200, map[string]bool{"ok": true})
}

func pluginConnector(api *serverapi.Client) sessionmcp.Connector {
	return func(ctx context.Context, id sessionmcp.Identity, admitted sessionmcp.Admission) (*mcp.ClientSession, error) {
		if admitted.Transport != "stdio" {
			return sessionmcp.HTTPConnector(ctx, id, admitted)
		}
		if admitted.Definition == nil {
			return nil, errors.New("插件启动声明不可用")
		}
		prepared, err := api.PrepareSandbox(ctx, serverapi.Lookup{SessionID: id.SessionID, UserID: id.UserID})
		if err != nil {
			return nil, err
		}
		binding, err := execution.PreparedSandboxMCPBinding(prepared)
		if err != nil {
			return nil, err
		}
		definition := admitted.Definition
		digest := sha256.Sum256([]byte(admitted.Digest))
		root := path.Join("/root/.blade/mcp-packages", admitted.Plugin, hex.EncodeToString(digest[:]))
		data := path.Join("/root/.blade/runtime", id.SessionID, "plugin-data", admitted.Plugin)
		expand := func(value string) string {
			return strings.NewReplacer("${PLUGIN_ROOT}", root, "${PLUGIN_DATA}", data).Replace(value)
		}
		command := definition.Command
		if strings.HasPrefix(command, "./") {
			command = path.Join(root, command)
		}
		cwd := definition.CWD
		if cwd == "" {
			cwd = root
		} else if strings.HasPrefix(cwd, "./") {
			cwd = path.Join(root, cwd)
		} else {
			cwd = expand(cwd)
		}
		args := make([]string, len(definition.Args))
		for i, value := range definition.Args {
			args[i] = expand(value)
		}
		env := map[string]string{"PLUGIN_ROOT": root, "PLUGIN_DATA": data}
		for name, value := range definition.Env {
			env[name] = expand(value)
		}
		for name, value := range admitted.Environment {
			env[name] = value
		}
		return execution.ConnectSandboxMCP(ctx, binding, execution.StdioCommand{ProtocolClient: sessionmcp.InvocationClient(id, admitted), PackageSource: admitted.PackageRoot, PackageRoot: root, Command: command, Args: args, CWD: cwd, DataDir: data, Env: env})
	}
}

package sessionmcp

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// RunProgram uses the same admission and runtime validation as ordinary calls,
// but preserves structured data rather than applying the model text budget.
func (d *Dispatcher) RunProgram(ctx context.Context, identity Identity, source, name string, args map[string]any) (Result, error) {
	remote, err := d.AdmitAndDispatch(ctx, identity, source, name, args, AgentPurpose)
	if err != nil {
		return Result{}, err
	}
	return NormalizeProgramResult(remote)
}

// RunOptions selects an unarchived response for a standalone App host.
type RunOptions struct{ AppOnly bool }

// Run retains only gateway-derived identity and an archived, same-source App.
// Result metadata is never interpreted as credentials or a dispatch target.
func (d *Dispatcher) Run(ctx context.Context, identity Identity, source, name string, args map[string]any, purpose Purpose, workspace string, options ...RunOptions) (Result, error) {
	if name == ConnectorGuideTool {
		admitted, err := d.admitted(ctx, identity, source, purpose)
		if err != nil {
			return Result{}, err
		}
		if admitted.Guide != nil {
			remote, err := readGuideResult(admitted, args)
			if err != nil {
				return Result{}, err
			}
			// Host-owned guide text is bounded in Unicode characters. Generic MCP
			// normalization uses bytes and would truncate valid Chinese guides.
			return Result{Output: remote.Content[0].(*mcp.TextContent).Text}, nil
		}
	}

	admitted, err := d.admitted(ctx, identity, source, purpose)
	if err != nil {
		return Result{}, err
	}
	if admitted.RuleValues[name] == "off" {
		return Result{}, domainError("用户已在连接器设置中关闭此操作")
	}
	tools, err := d.inspectAdmitted(ctx, identity, admitted, purpose, 20*time.Second)
	if err != nil {
		return Result{}, err
	}
	var definition *mcp.Tool
	for _, tool := range tools {
		if tool.Name == name {
			definition = tool
			break
		}
	}
	if definition == nil {
		return Result{}, errors.New("工具未对当前用途开放")
	}
	appOnly := purpose == WebPurpose && len(options) > 0 && options[0].AppOnly
	ui, _ := definition.Meta["ui"].(map[string]any)
	uri, _ := ui["resourceUri"].(string)
	if uri == "" {
		uri, _ = ui["resourceURI"].(string)
	}
	needsAppResult := appOnly || strings.HasPrefix(uri, "ui://")
	remote, appResult, err := d.admitAndDispatch(ctx, identity, source, name, args, purpose, needsAppResult)
	if err != nil {
		return Result{}, err
	}
	if appOnly {
		if err := validateAppResultBudget(appResult); err != nil {
			return Result{}, err
		}
		fileResult, _ := remote.Meta[Namespace+"file_result"].(map[string]any)
		return Result{AppResponse: appResult, FileResult: fileResult}, nil
	}
	result := NormalizeResult(remote)
	title := definition.Title
	if title == "" {
		title = name
	}
	result.Presentation = &Presentation{ServerID: source, ToolName: name, DisplayName: title}
	if remote.IsError && result.Metadata != nil && result.Metadata["connector_authorizations"] != nil {
		return result, nil
	}
	if !strings.HasPrefix(uri, "ui://") {
		return result, nil
	}
	archived, err := d.archiveApp(ctx, identity, source, definition, title, uri, args, appResult, workspace)
	if err != nil {
		if result.Metadata == nil {
			result.Metadata = map[string]any{}
		}
		result.Metadata["app_error"] = "界面暂时不可用，操作结果已保留"
		return result, nil
	}
	result.Presentation.UI = archived
	return result, nil
}
func (d *Dispatcher) archiveApp(ctx context.Context, id Identity, source string, definition *mcp.Tool, title, uri string, args map[string]any, result *mcp.CallToolResult, workspace string) (map[string]any, error) {
	if err := validateAppResultBudget(result); err != nil {
		return nil, err
	}
	resource, err := d.readAppResourceForPurpose(ctx, id, source, uri, AppResourcePurpose)
	if err != nil {
		return nil, err
	}
	admitted, err := d.admitted(ctx, id, source, AppResourcePurpose)
	if err != nil {
		return nil, err
	}
	tools, err := d.Inspect(ctx, id, source, AppWebPurpose)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(tools))
	for _, tool := range tools {
		names = append(names, tool.Name)
	}
	var random [16]byte
	if _, err = rand.Read(random[:]); err != nil {
		return nil, err
	}
	sourceID := hex.EncodeToString(random[:])
	app := map[string]any{
		"sourceId":     sourceID,
		"resourceUri":  uri,
		"mimeType":     resource.MIMEType,
		"resourceMeta": resource.Meta,
		"toolInput":    args,
		"toolResult":   result,
	}
	card := map[string]any{}
	for key, value := range app {
		card[key] = value
	}
	card["html"] = resource.HTML
	card["serverAlias"] = source
	card["plugin"] = admitted.Plugin
	card["toolName"] = definition.Name
	card["appToolNames"] = names
	toolObj := map[string]any{"name": definition.Name}
	if definition.Title != "" {
		toolObj["title"] = definition.Title
	}
	if definition.Description != "" {
		toolObj["description"] = definition.Description
	}
	if definition.InputSchema != nil {
		toolObj["inputSchema"] = definition.InputSchema
	}
	card["toolInfo"] = map[string]any{"tool": toolObj}
	encoded, err := json.Marshal(card)
	if err != nil {
		return nil, err
	}
	if id.SessionID == "" || strings.ContainsAny(id.SessionID, "/\\") {
		return nil, errors.New("会话无效")
	}
	directory := filepath.Join(workspace, ".resource-meta", id.SessionID, "mcp-apps")
	if err = os.MkdirAll(directory, 0700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	f, err := root.OpenFile(sourceID+".json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, err
	}
	_, err = f.Write(encoded)
	closeErr := f.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	// History keeps a lightweight reference without 2 MiB HTML or UI-only result._meta,
	// while retaining fields expected by published SDK isToolUiCard/isMcpAppData guards.
	lightRef := map[string]any{
		"sourceId":     sourceID,
		"resourceUri":  uri,
		"mimeType":     resource.MIMEType,
		"resourceMeta": resource.Meta,
		"toolInput":    map[string]any{},
		"toolResult":   map[string]any{},
	}
	return map[string]any{"resourceUri": uri, "mcpApp": lightRef, "target": "inline", "height": 320, "title": title}, nil
}

// AppResource contains only validated, redacted MCP App presentation data.
type AppResource struct {
	HTML     string
	MIMEType string
	Meta     mcp.Meta
}

// ReadAppResource is shared by chat cards and file openers. It never archives.
func (d *Dispatcher) ReadAppResource(ctx context.Context, id Identity, source, uri string) (*AppResource, error) {
	return d.readAppResourceForPurpose(ctx, id, source, uri, ResourcePurpose)
}

func (d *Dispatcher) readAppResourceForPurpose(ctx context.Context, id Identity, source, uri string, purpose Purpose) (*AppResource, error) {
	resources, err := d.readResourceForPurpose(ctx, id, source, uri, purpose)
	if err != nil {
		return nil, err
	}
	var resource *mcp.ResourceContents
	for _, candidate := range resources.Contents {
		if candidate != nil && candidate.URI == uri {
			resource = candidate
			break
		}
	}
	if resource == nil {
		return nil, errors.New("界面不存在")
	}
	media, params, err := mime.ParseMediaType(resource.MIMEType)
	if err != nil || media != "text/html" || params["profile"] != "mcp-app" {
		return nil, errors.New("界面类型无效")
	}
	admitted, err := d.admitted(ctx, id, source, purpose)
	if err != nil {
		return nil, err
	}
	html := resource.Text
	if resource.Blob != nil {
		html = string(resource.Blob)
	}
	html = redactText(html, admitted.Sensitive)
	if len(html) > 2<<20 || !utf8.ValidString(html) {
		return nil, errors.New("界面超过上限或文本无效")
	}
	resourceMeta := mcp.Meta{}
	if value, ok := resource.Meta["ui"]; ok {
		cleaned := redactValue(value, admitted.Sensitive)
		encoded, err := json.Marshal(cleaned)
		if err != nil || len(encoded) > 32<<10 {
			return nil, errors.New("界面元数据超过上限")
		}
		resourceMeta["ui"] = cleaned
	}
	return &AppResource{HTML: html, MIMEType: resource.MIMEType, Meta: resourceMeta}, nil
}

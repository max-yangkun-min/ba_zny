package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type SessionToolDefinitions struct {
	Tools     []json.RawMessage `json:"tools"`
	ToolNames map[string]string `json:"tool_names"`
}

// SessionTools projects the discovered catalog without network IO. Calls still
// go through Dispatcher.Run and its fresh ownership, credential and tool checks.
func (s *Store) SessionTools(ctx context.Context, id Identity) (SessionToolDefinitions, error) {
	result := SessionToolDefinitions{Tools: []json.RawMessage{}, ToolNames: map[string]string{}}
	if _, _, err := s.owner(ctx, id); err != nil {
		return result, err
	}
	unlock, err := s.lockSessionMCP(id)
	if err != nil {
		return result, err
	}
	if unlock == nil {
		return result, nil
	}
	defer unlock()
	sources, err := s.sessionSources(id)
	if err != nil || len(sources) == 0 {
		return result, err
	}
	sources = slices.DeleteFunc(sources, func(source sessionSource) bool {
		return source.Revoked || (source.Exposure != "eager" && len(source.EagerTools) == 0)
	})
	if len(sources) == 0 {
		return result, nil
	}
	catalog, err := s.sessionCatalog(ctx, id, sources)
	if err != nil {
		return result, err
	}
	type candidate struct {
		source sessionSource
		tool   *mcp.Tool
	}
	var candidates []candidate
	for _, source := range sources {
		for _, tool := range catalog[source.ID] {
			if source.Exposure == "eager" || slices.Contains(source.EagerTools, tool.Name) {
				candidates = append(candidates, candidate{source, tool})
			}
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		ap, bp := slices.Contains(a.source.EagerTools, a.tool.Name), slices.Contains(b.source.EagerTools, b.tool.Name)
		if ap != bp {
			return ap
		}
		if a.source.ID != b.source.ID {
			return a.source.ID < b.source.ID
		}
		return a.tool.Name < b.tool.Name
	})
	budget := 0
	for _, item := range candidates {
		tool := item.tool
		runtime := "mcp_" + item.source.ID + ":" + tool.Name
		redactToolDefinition(tool, []string{item.source.Token})
		schema, err := json.Marshal(tool.InputSchema)
		if err != nil {
			return result, err
		}
		var parameters any
		if json.Unmarshal(schema, &parameters) != nil || externalSchemaRef(parameters) {
			continue
		}
		name := sessionToolName(item.source.ID, tool.Name, result.ToolNames)
		description := tool.Description
		if description == "" {
			description = tool.Name
		}
		definition, err := json.Marshal(map[string]any{"type": "function", "function": map[string]any{"name": name, "description": description, "parameters": json.RawMessage(schema)}})
		if err != nil {
			return result, err
		}
		if len(result.Tools) >= 32 || budget+len(definition) > 65536 {
			continue
		} // Overflow remains available via lazy_tool_inspect/run.
		result.Tools = append(result.Tools, definition)
		result.ToolNames[name] = runtime
		budget += len(definition)
	}
	return result, nil
}

// sessionCatalog applies the same selection rules to names and eager schemas.
func (s *Store) sessionCatalog(ctx context.Context, id Identity, sources []sessionSource) (map[string][]*mcp.Tool, error) {
	if len(sources) == 0 {
		return nil, nil
	}
	disabled, err := s.sessionDisabledTools(ctx, id)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(filepath.Join(s.Workspace, ".resource-meta", id.SessionID))
	if err != nil {
		return nil, err
	}
	defer root.Close()
	var catalog map[string]struct {
		Tools []*mcp.Tool `json:"tools"`
	}
	if err = readPackageJSON(root, "mcp-tool-catalog.json", &catalog); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, domainError("会话 MCP 工具目录缺失，请刷新来源")
		}
		return nil, err
	}
	selected := make(map[string][]*mcp.Tool, len(sources))
	for _, source := range sources {
		if source.Revoked {
			continue
		}
		entry, found := catalog[source.ID]
		if !found {
			return nil, domainError("会话 MCP 工具目录缺失，请刷新来源")
		}
		for _, tool := range entry.Tools {
			if tool == nil || !toolVisibleTo(tool, AgentPurpose) ||
				(source.IncludeTools != nil && !slices.Contains(source.IncludeTools, tool.Name)) ||
				slices.Contains(disabled, "mcp_"+source.ID+":"+tool.Name) {
				continue
			}
			selected[source.ID] = append(selected[source.ID], tool)
		}
	}
	return selected, nil
}

var sessionToolNameChars = regexp.MustCompile(`[^A-Za-z0-9_-]`)

// Allocate names against the full map: a generated suffix can also match a
// different tool's original name after normalization or truncation.
func sessionToolName(source, tool string, used map[string]string) string {
	base := sessionToolNameChars.ReplaceAllString("mcp_"+source+"__"+tool, "_")
	if len(base) > 64 {
		base = base[:64]
	}
	name := base
	for counter := 1; ; counter++ {
		if _, exists := used[name]; !exists {
			return name
		}
		suffix := fmt.Sprintf("_%02d", counter)
		prefix := base
		if len(prefix)+len(suffix) > 64 {
			prefix = prefix[:64-len(suffix)]
		}
		name = prefix + suffix
	}
}

func externalSchemaRef(value any) bool {
	switch value := value.(type) {
	case map[string]any:
		if ref, ok := value["$ref"].(string); ok && !strings.HasPrefix(ref, "#") {
			return true
		}
		for _, child := range value {
			if externalSchemaRef(child) {
				return true
			}
		}
	case []any:
		for _, child := range value {
			if externalSchemaRef(child) {
				return true
			}
		}
	}
	return false
}

// sessionDisabledTools is shared by catalog projection and fresh execution admission.
func (s *Store) sessionDisabledTools(ctx context.Context, id Identity) ([]string, error) {
	var disabledJSON sql.NullString
	if err := s.DB.QueryRowContext(ctx, `SELECT disable_tools_json FROM sessions WHERE id=`+s.bind(1), id.SessionID).Scan(&disabledJSON); err != nil {
		return nil, err
	}
	var disabled []string
	if disabledJSON.Valid && json.Unmarshal([]byte(disabledJSON.String), &disabled) != nil {
		return nil, domainError("会话工具设置无效")
	}
	return disabled, nil
}

package cmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/spf13/cobra"
)

func newMCPCmd() *cobra.Command {
	c := &cobra.Command{Use: "mcp", Short: "MCP 兼容运行时"}
	c.AddCommand(newMCPLegacyCmd())
	return c
}

func newMCPLegacyCmd() *cobra.Command {
	var skill string
	c := &cobra.Command{
		Use: "legacy --skill <skill-id>", Short: "以 MCP stdio 服务暴露旧 tools.py Skill",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(skill) == "" {
				return errors.New("--skill 不能为空")
			}
			return runLegacyMCP(cmd.Context(), skill)
		},
	}
	c.Flags().StringVar(&skill, "skill", "", "Skill ID")
	return c
}

func bladeRequest(ctx context.Context, path string, body any) (map[string]any, error) {
	base, token := mcpAPIConfigValues()
	base = strings.TrimRight(base, "/")
	if base == "" || token == "" {
		return nil, errors.New("BLADE_API_URL and BLADE_API_TOKEN are required")
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+path, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Blade-Client", "blade-cli")
	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("Blade Skill API is unavailable: %w", err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("Blade Skill API returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, fmt.Errorf("Blade Skill API returned invalid JSON: %w", err)
	}
	return payload, nil
}

func mcpAPIConfigValues() (string, string) {
	base, token := flagAPIURL, flagAPITok
	if base == "" {
		base = os.Getenv("BLADE_API_URL")
	}
	if token == "" {
		token = os.Getenv("BLADE_API_TOKEN")
	}
	return base, token
}

func legacyPath(action string) (string, error) {
	s := os.Getenv("BLADE_SESSION_ID")
	if s == "" {
		return "", errors.New("BLADE_SESSION_ID is required")
	}
	return "/api/sessions/" + url.PathEscape(s) + "/" + action, nil
}

func runLegacyMCP(ctx context.Context, skill string) error {
	path, err := legacyPath("skills:mcp-tools")
	if err != nil {
		return err
	}
	payload, err := bladeRequest(ctx, path, map[string]any{"skill": skill})
	if err != nil {
		return err
	}
	server := mcp.NewServer(&mcp.Implementation{Name: "blade-legacy-skill-" + skill, Version: "1"}, nil)
	tools, _ := payload["tools"].([]any)
	for _, raw := range tools {
		item, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		name, ok := item["name"].(string)
		if !ok || name == "" {
			continue
		}
		schema := item["input_schema"]
		if schema == nil {
			schema = item["signature"]
		}
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		encoded, _ := json.Marshal(schema)
		var parsed jsonschema.Schema
		if json.Unmarshal(encoded, &parsed) != nil || parsed.Type == "" {
			parsed.Type = "object"
		}
		resolved, resolveErr := parsed.Resolve(nil)
		if resolveErr != nil {
			return fmt.Errorf("tool %q schema invalid: %w", name, resolveErr)
		}
		description, _ := item["description"].(string)
		tool := &mcp.Tool{Name: name, Description: description, InputSchema: &parsed}
		capturedName, capturedSchema := name, resolved
		server.AddTool(tool, func(callCtx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var args map[string]any
			if len(req.Params.Arguments) > 0 {
				if err := json.Unmarshal(req.Params.Arguments, &args); err != nil {
					return nil, err
				}
			}
			if args == nil {
				args = map[string]any{}
			}
			if err := capturedSchema.Validate(&args); err != nil {
				return nil, fmt.Errorf("invalid arguments: %w", err)
			}
			runPath, e := legacyPath("skills:run-tool")
			if e != nil {
				return nil, e
			}
			out, e := bladeRequest(callCtx, runPath, map[string]any{"skill": skill, "tool": capturedName, "args": args})
			if e != nil {
				return nil, e
			}
			result := out["result"]
			if _, ok := out["result_file"]; ok {
				result = out
			}
			if obj, ok := result.(map[string]any); ok {
				b, _ := json.Marshal(obj)
				return &mcp.CallToolResult{StructuredContent: json.RawMessage(b)}, nil
			}
			if list, ok := result.([]any); ok {
				b, _ := json.Marshal(map[string]any{"result": list})
				return &mcp.CallToolResult{StructuredContent: json.RawMessage(b)}, nil
			}
			if text, ok := result.(string); ok {
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: text}}}, nil
			}
			b, _ := json.Marshal(result)
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(b)}}}, nil
		})
	}
	return server.Run(ctx, &mcp.StdioTransport{})
}

package sessionmcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type EntityTool struct {
	Server string `json:"server"`
	Tool   string `json:"tool"`
}

func entityTool(value any) *EntityTool {
	raw, _ := json.Marshal(value)
	var tool EntityTool
	if json.Unmarshal(raw, &tool) != nil || tool.Server == "" || tool.Tool == "" {
		return nil
	}
	return &tool
}

type EntityRef struct {
	Provider string `json:"provider"`
	Plugin   string `json:"plugin"`
	Server   string `json:"server"`
	ID       string `json:"id"`
	Label    string `json:"label"`
}
type EntityItem struct {
	EntityRef
	Description string `json:"description,omitempty"`
	Icon        string `json:"icon,omitempty"`
	DisplayName string `json:"display_name"`
}
type EntityCandidates struct {
	Items  []EntityItem `json:"items"`
	Errors []string     `json:"errors"`
}

// Only the immutable package determines automatic entity calls.
func (d *Dispatcher) entityCall(ctx context.Context, id Identity, source string, read bool, args map[string]any) (*mcp.CallToolResult, Admission, error) {
	admitted, err := d.admitted(ctx, id, source, EntityPurpose)
	if err != nil {
		return nil, Admission{}, err
	}
	return d.callAdmittedEntity(ctx, id, admitted, read, args)
}
func (d *Dispatcher) callAdmittedEntity(ctx context.Context, id Identity, admitted Admission, read bool, args map[string]any) (*mcp.CallToolResult, Admission, error) {
	declaration := admitted.Mentions
	if read {
		declaration = admitted.Context
	}
	if declaration == nil || declaration.Server != admitted.Server {
		return nil, admitted, domainError("此插件未声明条目用途")
	}
	result, err := d.dispatch(ctx, id, admitted, declaration.Tool, args, EntityPurpose)
	return result, admitted, err
}
func entityData(result *mcp.CallToolResult, out any) error {
	if result == nil || result.IsError {
		return errors.New("条目读取失败")
	}
	if result.StructuredContent != nil {
		raw, err := json.Marshal(result.StructuredContent)
		if err != nil {
			return err
		}
		return json.Unmarshal(raw, out)
	}
	for _, content := range result.Content {
		if block, ok := content.(*mcp.TextContent); ok {
			return json.Unmarshal([]byte(block.Text), out)
		}
	}
	return errors.New("条目内容不可用")
}
func packageIcon(admitted Admission) string {
	if admitted.Icon == "" {
		return ""
	}
	root, err := os.OpenRoot(admitted.PackageRoot)
	if err != nil {
		return ""
	}
	defer root.Close()
	file, err := root.Open(admitted.Icon)
	if err != nil {
		return ""
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 64<<10+1))
	if err != nil || len(raw) > 64<<10 {
		return ""
	}
	mime := http.DetectContentType(raw)
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
	default:
		return ""
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(raw)
}
func (d *Dispatcher) Mentions(ctx context.Context, id Identity, query, cursor string) (EntityCandidates, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	entries, err := d.List(ctx, id)
	out := EntityCandidates{Items: []EntityItem{}, Errors: []string{}}
	if err != nil {
		return out, err
	}
	if len(query) > 512 || len(cursor) > 512 {
		return out, domainError("搜索内容过长")
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	for _, entry := range entries {
		if !strings.HasPrefix(entry.ID, "plugin:") || !entry.Entities {
			continue
		}
		admitted, err := d.admitted(ctx, id, entry.ID, EntityPurpose)
		if err != nil {
			name := entry.DisplayName
			if name == "" {
				name = entry.ID
			}
			mu.Lock()
			out.Errors = append(out.Errors, name+"："+entry.Status)
			mu.Unlock()
			continue
		}
		if admitted.Mentions == nil || admitted.Mentions.Server != admitted.Server {
			continue
		}
		wg.Add(1)
		go func(admitted Admission) {
			defer wg.Done()
			result, admitted, err := d.callAdmittedEntity(ctx, id, admitted, false, map[string]any{"query": query, "cursor": cursor})
			var data struct {
				Items []struct {
					ID          string `json:"id"`
					Label       string `json:"label"`
					Description string `json:"description"`
				} `json:"items"`
			}
			if err == nil {
				err = entityData(result, &data)
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				out.Errors = append(out.Errors, "插件条目暂时无法加载，请稍后重试")
				return
			}
			name := admitted.DisplayName
			if name == "" {
				name = admitted.Plugin
			}
			icon := packageIcon(admitted)
			for i, item := range data.Items {
				if i >= 50 {
					break
				}
				if item.ID == "" || len(item.ID) > 2048 || item.Label == "" || len(item.Label) > 512 {
					continue
				}
				out.Items = append(out.Items, EntityItem{EntityRef: EntityRef{"plugin", admitted.Plugin, admitted.Server, item.ID, item.Label}, Description: item.Description, DisplayName: name, Icon: icon})
			}
		}(admitted)
	}
	wg.Wait()
	return out, nil
}

// A single complete snapshot replaces all prior selection content, even on failure.
func (d *Dispatcher) EntityContext(ctx context.Context, id Identity, refs []EntityRef) (map[string]any, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if len(refs) > 20 {
		return nil, domainError("每条消息最多选择 20 个插件条目")
	}
	groups := map[string][]string{}
	for _, ref := range refs {
		if ref.Provider != "plugin" || !validPackageName(ref.Plugin) || ref.Server == "" || strings.Contains(ref.Server, "/") || ref.ID == "" || len(ref.ID) > 2048 {
			return nil, domainError("插件条目无效")
		}
		source := "plugin:" + ref.Plugin + "/" + ref.Server
		groups[source] = append(groups[source], ref.ID)
	}
	var parts, versions []string
	var wg sync.WaitGroup
	var mu sync.Mutex
	for source, ids := range groups {
		wg.Add(1)
		go func(source string, ids []string) {
			defer wg.Done()
			result, admitted, err := d.entityCall(ctx, id, source, true, map[string]any{"ids": ids})
			var data struct {
				Text string `json:"text"`
			}
			if err == nil {
				err = entityData(result, &data)
			}
			text := data.Text
			if err != nil || text == "" || len(text) > 1<<20 {
				text = "所选条目读取失败，请明确告知用户内容暂时不可用；不要用先前条目内容回答。"
			}
			mu.Lock()
			parts = append(parts, source+"\n"+text)
			versions = append(versions, source+":"+admitted.Digest)
			mu.Unlock()
		}(source, ids)
	}
	wg.Wait()
	// Stable ordering lets Projector suppress unchanged content.
	slices.Sort(parts)
	slices.Sort(versions)
	return map[string]any{"refs": refs, "content": strings.Join(parts, "\n\n"), "version": strings.Join(versions, ";")}, nil
}

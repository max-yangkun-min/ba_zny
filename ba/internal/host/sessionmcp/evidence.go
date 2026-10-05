package sessionmcp

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Evidence is a saved source, authorized by the immutable installed package.
// The runner adds call/branch identity and the citation number before append.
type Evidence struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Text   string `json:"text"`
	URL    string `json:"url,omitempty"`
	Plugin string `json:"plugin"`
	Server string `json:"server"`
	Source string `json:"source"`
	Digest string `json:"digest"`
}

func trustedEvidence(ctx context.Context, result *mcp.CallToolResult, admitted Admission, tool string) []Evidence {
	if ctx.Err() != nil || result == nil || result.IsError || admitted.Plugin == "" || !slices.Contains(admitted.Evidence, EntityTool{Server: admitted.Server, Tool: tool}) {
		return nil
	}
	raw, err := json.Marshal(result.Meta[Namespace+"evidence"])
	if err != nil || len(raw) > 256<<10 {
		return nil
	}
	var items []Evidence
	if json.Unmarshal(raw, &items) != nil || len(items) > 20 {
		return nil
	}
	out := make([]Evidence, 0, len(items))
	for _, item := range items {
		if strings.TrimSpace(item.ID) == "" || len(item.ID) > 256 || strings.TrimSpace(item.Title) == "" || len(item.Title) > 1024 || strings.TrimSpace(item.Text) == "" || len(item.Text) > 64<<10 || !utf8.ValidString(item.Text) {
			return nil
		}
		item.ID = redactText(item.ID, admitted.Sensitive)
		item.Title = redactText(item.Title, admitted.Sensitive)
		item.Text = redactText(item.Text, admitted.Sensitive)
		item.URL = redactText(item.URL, admitted.Sensitive)
		parsed, err := url.Parse(item.URL)
		if err != nil || len(item.URL) > 2048 || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
			item.URL = ""
		}
		item.Plugin, item.Server, item.Source, item.Digest = admitted.Plugin, admitted.Server, admitted.ID, admitted.Digest
		out = append(out, item)
	}
	return out
}

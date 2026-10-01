package execution

import (
	"context"
	"encoding/json"
	"time"
)

// TextPage is a bounded display page. ContentChars includes the omitted
// portion, while checksum and line count describe the complete source file.
type TextPage struct {
	Content      string `json:"content"`
	ContentChars int    `json:"content_chars"`
	TotalLines   int    `json:"total_lines"`
	Checksum     string `json:"checksum"`
}

func (s *sandbox) ReadText(ctx context.Context, path string, offset, limit int) (TextPage, error) {
	raw, err := s.client.Call(ctx, "read-text-"+newID(), "read_text", map[string]any{
		"path": path, "offset": offset, "limit": limit, "agent_access": true,
	}, nil)
	if err != nil {
		return TextPage{}, err
	}
	var page TextPage
	err = json.Unmarshal(raw, &page)
	return page, err
}

func (d *desktop) ReadText(ctx context.Context, path string, offset, limit int) (TextPage, error) {
	raw, err := d.call(ctx, "read_text", map[string]any{
		"path": path, "offset": offset, "limit": limit, "agent_access": true,
	}, 120*time.Second)
	if err != nil {
		return TextPage{}, err
	}
	var page TextPage
	err = json.Unmarshal(raw, &page)
	return page, err
}

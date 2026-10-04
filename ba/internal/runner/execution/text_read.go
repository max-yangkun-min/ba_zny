package execution

import (
	"context"
	"encoding/json"
	"time"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// TextPage is a bounded display page. ContentChars includes the omitted
// portion, while checksum and line count describe the complete source file.
type TextPage = daemonrpc.TextPage

func (s *sandbox) ReadText(ctx context.Context, path string, offset, limit int) (TextPage, error) {
	raw, err := s.client.Call(ctx, "read-text-"+newID(), daemonrpc.MethodReadText, daemonrpc.TextReadParams{Path: path, Offset: offset, Limit: limit, AgentAccess: true}, nil)
	if err != nil {
		return TextPage{}, err
	}
	var page TextPage
	err = json.Unmarshal(raw, &page)
	return page, err
}

func (d *desktop) ReadText(ctx context.Context, path string, offset, limit int) (TextPage, error) {
	raw, err := d.call(ctx, daemonrpc.MethodReadText, daemonrpc.TextReadParams{Path: path, Offset: offset, Limit: limit, AgentAccess: true}, 120*time.Second)
	if err != nil {
		return TextPage{}, err
	}
	var page TextPage
	err = json.Unmarshal(raw, &page)
	return page, err
}

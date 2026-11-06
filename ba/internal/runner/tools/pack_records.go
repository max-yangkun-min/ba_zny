package tools

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/packrecords"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func (d *Dispatcher) packRecords(ctx context.Context, source, tool string, args map[string]any) loop.ToolResult {
	parts := strings.SplitN(strings.TrimPrefix(source, "pack:"), "/", 2)
	if len(parts) != 2 || !packrecords.Segment(parts[0]) || !packrecords.Segment(parts[1]) {
		return toolError("包数据来源无效")
	}
	endpoint := "/api/packs/" + parts[0] + "/records/" + parts[1]
	method := http.MethodGet
	query := url.Values{}
	var body any
	allowed := map[string]bool{}
	switch tool {
	case "pack_records_query":
		allowed = map[string]bool{"filter": true, "limit": true, "offset": true}
		query = queryArgs(args, "limit", "offset")
		if filter, ok := args["filter"]; ok {
			raw, err := json.Marshal(filter)
			if err != nil {
				return toolError("筛选条件无效")
			}
			query.Set("filter", string(raw))
		}
	case "pack_records_upsert":
		allowed = map[string]bool{"id": true, "data": true}
		method = http.MethodPost
		body = args
	case "pack_records_delete":
		allowed = map[string]bool{"id": true}
		method = http.MethodDelete
		id := textArg(args, "id")
		if !packrecords.Segment(id) {
			return toolError("记录标识无效")
		}
		endpoint += "/" + id
	default:
		return toolError("未知包数据工具")
	}
	for key := range args {
		if !allowed[key] {
			return toolError("包数据工具参数无效: " + key)
		}
	}
	result, err := d.platformAPI(ctx, method, endpoint, query, body)
	if err != nil {
		return toolError(err.Error())
	}
	return loop.ToolResult{Output: string(result)}
}

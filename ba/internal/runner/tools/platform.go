package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func jsonResult(value any) loop.ToolResult {
	raw, err := json.Marshal(value)
	if err != nil {
		return toolError(err.Error())
	}
	return loop.ToolResult{Output: string(raw)}
}
func (d *Dispatcher) platformRun(ctx context.Context, domain, tool string, args map[string]any) loop.ToolResult {
	for _, disabled := range d.spec.DisableTools {
		if disabled == "platform:"+domain {
			return toolError("当前会话未提供此工具")
		}
	}
	if err := platformtools.Validate(domain, tool, args); err != nil {
		return toolError("平台工具参数无效: " + err.Error())
	}
	if domain == "media" {
		return d.platformMedia(ctx, tool, args)
	}
	if domain == "code" {
		return d.attachSkill(ctx, textArg(args, "skill_path"))
	}
	if domain == "files" {
		if err := d.execution.EnsureRunning(ctx); err != nil {
			return toolError(err.Error())
		}
		name := d.resolvePath(textArg(args, "path"))
		const limit = 1 << 20
		if tool == "readFile" {
			data, err := d.execution.ReadFile(ctx, name, limit+1)
			if err != nil {
				return toolError(err.Error())
			}
			if len(data) > limit || !utf8.Valid(data) {
				return toolError("File must be UTF-8 text of at most 1 MiB; use a Skill MCP for large datasets")
			}
			return jsonResult(map[string]any{"path": name, "content": string(data)})
		}
		data := []byte(textArg(args, "content"))
		if len(data) > limit || !utf8.Valid(data) {
			return toolError("Content must be UTF-8 text of at most 1 MiB")
		}
		if err := d.writeBytes(ctx, name, data); err != nil {
			return toolError(err.Error())
		}
		return jsonResult(map[string]any{"path": name, "bytes_written": len(data)})
	}
	if domain == "ui" {
		return d.platformUI(ctx, args)
	}
	value, err := d.runPlatform(ctx, domain, tool, args)
	if err != nil {
		return toolError(err.Error())
	}
	if domain == "pack" && tool == "pack_profile_read" {
		var p struct {
			Version  string                      `json:"version"`
			Regions  map[string][]map[string]any `json:"regions"`
			Hidden   []string                    `json:"hidden"`
			Warnings []string                    `json:"warnings"`
		}
		if err := json.Unmarshal(value, &p); err != nil {
			return toolError("当前界面清单暂时无法读取")
		}
		return jsonResult(map[string]any{"version": p.Version, "regions": p.Regions, "hidden": p.Hidden, "warnings": p.Warnings, "description": "这里只调整界面，助手使用工具的能力不变。登录、提问、授权、恢复和恢复原版入口始终保留。"})
	}
	if domain == "project" {
		// The runner owns this session's history: it appends the workspace_change
		// record with its own branch tip and commits it. The server must not write
		// the record itself, otherwise its stale branch tip is rejected as
		// stale_target while the runner is busy waiting for this very tool call.
		var project struct {
			WorkspacePath   string         `json:"workspace_path"`
			WorkspaceChange map[string]any `json:"workspace_change"`
		}
		if json.Unmarshal(value, &project) != nil || project.WorkspacePath == "" {
			return toolError("项目已创建，但工作目录暂时无法确认；请先检查项目状态")
		}
		if project.WorkspaceChange == nil {
			return toolError("项目已创建，但工作目录变更记录缺失；请先检查项目状态")
		}
		data, err := json.Marshal(project.WorkspaceChange)
		if err != nil {
			return toolError("项目已创建，但工作目录变更记录无效；请先检查项目状态")
		}
		return loop.ToolResult{
			Output: string(value),
			Metadata: map[string]any{
				"workspace_changed": true,
				"workspace_change":  project.WorkspaceChange,
			},
			AppendRecords: []sessions.Entry{{
				Kind:     "workspace_change",
				LoopName: "root",
				Extra:    map[string]json.RawMessage{"data": data},
			}},
		}
	}
	return loop.ToolResult{Output: string(value)}
}
func numberArg(args map[string]any, key string, fallback int) int {
	if v, ok := args[key].(float64); ok {
		return int(v)
	}
	if v, ok := args[key].(int); ok {
		return v
	}
	return fallback
}
func selected(args map[string]any, keys ...string) map[string]any {
	out := map[string]any{}
	for _, key := range keys {
		if value, ok := args[key]; ok {
			out[key] = value
		}
	}
	return out
}
func queryArgs(args map[string]any, keys ...string) url.Values {
	out := url.Values{}
	for _, key := range keys {
		if v, ok := args[key]; ok {
			out.Set(key, fmt.Sprint(v))
		}
	}
	return out
}
func (d *Dispatcher) platformAPI(ctx context.Context, method, endpoint string, q url.Values, body any) (json.RawMessage, error) {
	if d.api == nil {
		return nil, fmt.Errorf("平台服务暂不可用")
	}
	return d.api.PlatformAPI(ctx, d.lookup, d.env["BLADE_API_TOKEN"], platformtools.NewRequest(method, endpoint, q, body))
}
func (d *Dispatcher) runPlatform(ctx context.Context, domain, tool string, args map[string]any) (json.RawMessage, error) {
	sid := d.spec.SessionID
	session := "/api/sessions/" + sid
	method, endpoint := "GET", ""
	var body any
	q := url.Values{}
	switch domain {
	case "pack":
		switch tool {
		case "pack_profile_read":
			endpoint = "/api/profile"
		case "pack_layout_apply":
			method = "POST"
			endpoint = "/api/packs/layout"
			body = args
		case "pack_miniapp_set_hidden":
			method = "PUT"
			endpoint = "/api/me/miniapps/" + url.PathEscape(textArg(args, "name")) + "/hidden"
			body = map[string]any{"hidden": args["hidden"]}
		case "pack_reset":
			method = "POST"
			endpoint = "/api/styles/reset"
		}
	case "feedback":
		if tool != "create" {
			return nil, fmt.Errorf("未知平台工具: feedback.%s", tool)
		}
		return d.platformFeedback(ctx, args)
	case "schedule":
		endpoint = "/api/scheduled-tasks"
		if tool != "list" && tool != "create" {
			endpoint += "/" + url.PathEscape(textArg(args, "task_id"))
		}
		switch tool {
		case "create":
			method = "POST"
			b := selected(args, "title", "description", "script", "prompt", "cron", "timezone", "workdir")
			b["source_session_id"] = sid
			if _, ok := b["workdir"]; !ok {
				b["workdir"] = d.cwd()
			}
			body = b
		case "update":
			method = "PATCH"
			body = selected(args, "title", "description", "script", "prompt", "cron", "timezone", "workdir")
		case "stop", "start", "renew":
			method = "POST"
			endpoint += "/" + tool
		case "delete":
			method = "DELETE"
		case "runs":
			endpoint += "/runs"
			q = queryArgs(args, "offset", "run_id")
		}
	case "memory":
		endpoint = "/api/memories"
		switch tool {
		case "get":
			endpoint += fmt.Sprintf("/%d", numberArg(args, "id", 0))
		case "write":
			method = "POST"
			body = args
		default:
			q = queryArgs(args, "scope", "owner", "topic", "skill_name", "offset")
			q.Set("limit", fmt.Sprint(numberArg(args, "limit", 20)))
			if tool == "search" {
				q.Set("keyword", textArg(args, "query"))
				if args["include_disabled"] != true {
					q.Set("status", "active")
				}
			}
		}
	case "history":
		return d.platformHistory(ctx, tool, args)
	case "kanban":
		boardID := numberArg(args, "project_id", 0)
		if tool == "create" && boardID == 0 && args["assignee_type"] == "user" {
			return nil, fmt.Errorf("当前对话看板只能派给智能体；指派给人请指定项目看板")
		}
		if tool == "project_current" || boardID == 0 {
			lookup := url.Values{"create": []string{"false"}}
			if tool == "create" {
				lookup.Set("create", "true")
			}
			raw, err := d.platformAPI(ctx, "GET", "/api/agent-board/sessions/"+sid+"/task-container", lookup, nil)
			if err != nil {
				return nil, err
			}
			if tool == "project_current" {
				return raw, nil
			}
			var board struct {
				ID int `json:"id"`
			}
			if json.Unmarshal(raw, &board) != nil || board.ID == 0 {
				return nil, fmt.Errorf("当前对话还没有看板")
			}
			boardID = board.ID
		}
		endpoint = fmt.Sprintf("/api/agent-board/projects/%d", boardID)
		switch tool {
		case "project_get":
		case "project_members":
			endpoint += "/members"
		default:
			endpoint += "/board-tasks"
			if tool != "list" && tool != "create" {
				endpoint += fmt.Sprintf("/%d", numberArg(args, "task_id", 0))
			}
			switch tool {
			case "create":
				method = "POST"
				body = selected(args, "title", "description", "assignee_type", "assignee_name", "solution_id", "biz_role_id")
				body.(map[string]any)["origin_session_id"] = sid
			case "update":
				method = "PATCH"
				body = selected(args, "title", "description", "status", "assignee_type", "assignee_name", "solution_id", "biz_role_id")
				if body.(map[string]any)["assignee_type"] == "agent" {
					body.(map[string]any)["origin_session_id"] = sid
				}
				if len(body.(map[string]any)) == 0 {
					return nil, fmt.Errorf("至少提供一个更新字段")
				}
			case "stop":
				method = "POST"
				endpoint += "/stop"
				body = map[string]any{"requester_session_id": sid}
			}
		}
	case "room":
		q.Set("session_id", sid)
		switch tool {
		case "read":
			endpoint = "/api/room-agent/messages"
			q.Set("limit", fmt.Sprint(numberArg(args, "limit", 50)))
			if _, ok := args["after"]; ok {
				q.Set("after", fmt.Sprint(args["after"]))
			}
		case "say":
			endpoint = "/api/room-agent/say"
			method = "POST"
			b := selected(args, "text", "in_reply_to_seq")
			b["session_id"] = sid
			if mentions, ok := args["mentions"].([]any); ok {
				refs := []map[string]string{}
				for _, v := range mentions {
					refs = append(refs, map[string]string{"kind": "user", "member_id": v.(string)})
				}
				b["mentions"] = refs
			}
			body = b
			q = nil
		case "files_list":
			endpoint = "/api/room-agent/files"
		case "files_show":
			endpoint = "/api/room-agent/stage"
			method = "POST"
			file := textArg(args, "name")
			if args["clear"] == true {
				file = ""
			} else if file == "" {
				return nil, fmt.Errorf("请选择共享文件，或使用 clear 下屏")
			}
			body = map[string]any{"session_id": sid, "file_name": file}
			q = nil
		}
	case "topic":
		endpoint = "/api/topic-agent/files"
		q.Set("session_id", sid)
	case "ports":
		endpoint = session + "/ports"
		if tool == "acquire" {
			method = "POST"
			endpoint += "/acquire"
			body = map[string]any{}
		} else if tool == "release" {
			method = "DELETE"
			port := numberArg(args, "port", 0)
			if port > 65535 {
				return nil, fmt.Errorf("端口不能超过 65535")
			}
			endpoint += fmt.Sprintf("/%d", port)
		}
	case "project":
		endpoint = "/api/agent-board/projects/from-session"
		method = "POST"
		b := selected(args, "path", "name", "upgrade_solution")
		b["session_id"] = sid
		body = b
	case "background":
		endpoint = session + "/background-tasks"
		if tool != "list" {
			endpoint += "/" + textArg(args, "task_id")
			if tool == "stop" {
				method = "POST"
				endpoint += "/stop"
			} else {
				q.Set("tail", fmt.Sprint(numberArg(args, "tail", 80)))
			}
		}
	default:
		return nil, fmt.Errorf("未知平台能力")
	}
	return d.platformAPI(ctx, method, endpoint, q, body)
}
func (d *Dispatcher) platformUI(ctx context.Context, args map[string]any) loop.ToolResult {
	uri, file := textArg(args, "url"), textArg(args, "html_path")
	if (uri == "") == (file == "") {
		return toolError("必须且只能提供 url 或 html_path")
	}
	target := textArg(args, "target")
	if target == "" {
		target = "preview"
		if file != "" {
			target = "inline"
		}
	}
	ui := map[string]any{"target": target, "height": numberArg(args, "height", 240)}
	if title := textArg(args, "title"); title != "" {
		ui["title"] = title
	}
	if uri != "" {
		parsed, err := url.Parse(uri)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return toolError("url 必须是完整 HTTP(S) URL")
		}
		ui["resourceUri"] = uri
		if target == "preview" {
			if _, err = d.platformAPI(ctx, "POST", "/api/sessions/"+d.spec.SessionID+"/preview-url", nil, map[string]string{"url": uri}); err != nil {
				return toolError(err.Error())
			}
		}
	} else {
		resolved := file
		if !filepath.IsAbs(resolved) {
			resolved = filepath.Join(d.cwd(), resolved)
		}

		resolved = filepath.Clean(resolved)
		root := filepath.Clean(d.workspaceRoot())
		if resolved != root && !strings.HasPrefix(resolved, root+string(filepath.Separator)) {
			return toolError("HTML 必须位于当前工作区")
		}
		if target == "preview" {
			info, err := d.execution.Stat(ctx, resolved)
			if err != nil {
				return environmentError(err)
			}
			if !info.Exists || info.IsDir {
				return toolError("HTML 必须是当前工作区文件")
			}
		} else {
			data, err := d.execution.ReadWorkspaceFile(ctx, resolved, d.workspaceRoot(), 200*1024)
			if err != nil {
				return environmentError(err)
			}
			if strings.TrimSpace(string(data)) == "" {
				return toolError("HTML 文件不能为空")
			}
			ui["resourceHTML"] = string(data)
		}
		ui["sourcePath"] = resolved

	}
	return jsonResult(map[string]any{"message": "已展示页面。", "_meta": map[string]any{"ui": ui}})
}
func dateRange(args map[string]any) (time.Time, time.Time, error) {
	var from, to time.Time
	for _, key := range []string{"from", "to"} {
		s := textArg(args, key)
		if s == "" {
			continue
		}
		v, err := time.Parse("2006-01-02", s)
		if err != nil {
			return from, to, fmt.Errorf("%s 必须为 YYYY-MM-DD", key)
		}
		if key == "from" {
			from = v
		} else {
			to = v.AddDate(0, 0, 1)
		}
	}
	if !from.IsZero() && !to.IsZero() && !from.Before(to) {
		return from, to, fmt.Errorf("起始日期不能晚于结束日期")
	}
	return from, to, nil
}
func inDates(item map[string]any, from, to time.Time) bool {
	if from.IsZero() && to.IsZero() {
		return true
	}
	s, _ := item["updated_at"].(string)
	v, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		v, err = time.Parse("2006-01-02T15:04:05", s)
	}
	return err == nil && (from.IsZero() || !v.Before(from)) && (to.IsZero() || v.Before(to))
}
func (d *Dispatcher) platformHistory(ctx context.Context, tool string, args map[string]any) (json.RawMessage, error) {
	if tool == "history" {
		raw, err := d.platformAPI(ctx, "GET", "/api/sessions/"+textArg(args, "session_id")+"/history", nil, nil)
		if err != nil {
			return nil, err
		}
		var payload map[string]any
		if err = json.Unmarshal(raw, &payload); err != nil {
			return nil, err
		}
		max := numberArg(args, "max_messages", 50)
		if nodes, ok := payload["nodes"].([]any); ok && len(nodes) > max {
			payload["nodes"] = nodes[len(nodes)-max:]
			payload["truncated"] = true
		}
		return json.Marshal(payload)
	}
	if tool == "files" {
		return d.historyFiles(ctx, textArg(args, "session_id"), textArg(args, "path"))
	}
	from, to, err := dateRange(args)
	if err != nil {
		return nil, err
	}
	limit := numberArg(args, "limit", 20)
	if tool == "find_file" {
		limit = numberArg(args, "session_limit", 20)
		if _, err = path.Match(textArg(args, "pattern"), ""); err != nil {
			return nil, fmt.Errorf("文件名 pattern 无效")
		}
	}
	if limit > 200 {
		return nil, fmt.Errorf("单次最多查询 200 个会话，请分页")
	}
	fetch := limit
	if !from.IsZero() || !to.IsZero() {
		fetch = 200
	}
	q := url.Values{"limit": []string{fmt.Sprint(fetch)}, "offset": []string{fmt.Sprint(numberArg(args, "offset", 0))}}
	if tool == "search" {
		q.Set("q", textArg(args, "query"))
	}
	raw, err := d.platformAPI(ctx, "GET", "/api/sessions", q, nil)
	if err != nil {
		return nil, err
	}
	var payload map[string]any
	if err = json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	items, _ := payload["items"].([]any)
	filtered := []any{}
	for _, value := range items {
		item, ok := value.(map[string]any)
		if ok && inDates(item, from, to) {
			filtered = append(filtered, item)
			if len(filtered) == limit {
				break
			}
		}
	}
	if tool != "find_file" {
		payload["items"] = filtered
		return json.Marshal(payload)
	}
	found := []any{}
	scanned := 0
	for _, value := range filtered {
		item := value.(map[string]any)
		sid, _ := item["id"].(string)
		pending := []string{""}
		for len(pending) > 0 && scanned < 200 {
			dir := pending[0]
			pending = pending[1:]
			scanned++
			entries, err := d.historyFiles(ctx, sid, dir)
			if err != nil {
				return nil, err
			}
			var files []map[string]any
			if json.Unmarshal(entries, &files) != nil {
				return nil, fmt.Errorf("文件目录结果无效")
			}
			for _, file := range files {
				name, _ := file["name"].(string)
				relative := path.Join(dir, name)
				isDir, _ := file["is_dir"].(bool)
				if isDir {
					pending = append(pending, relative)
					continue
				}
				match, _ := path.Match(textArg(args, "pattern"), name)
				if match {
					found = append(found, map[string]any{"session_id": sid, "path": relative, "file": file})
				}
			}
		}
	}
	return json.Marshal(map[string]any{"items": found, "directories_scanned": scanned, "truncated": scanned >= 200})
}
func (d *Dispatcher) historyFiles(ctx context.Context, sid, dir string) (json.RawMessage, error) {
	if strings.Contains(dir, "\\") || strings.HasPrefix(dir, "/") {
		return nil, fmt.Errorf("目录必须是工作区相对路径")
	}
	for _, p := range strings.Split(dir, "/") {
		if p == ".." {
			return nil, fmt.Errorf("目录不能包含 ..")
		}
	}
	endpoint := "/api/sessions/" + sid + "/ls/"
	if dir != "" {
		endpoint += strings.TrimSuffix(dir, "/")
	}
	return d.platformAPI(ctx, "GET", endpoint, nil, nil)
}

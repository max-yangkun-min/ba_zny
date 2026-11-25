package platformtools

import (
	"encoding/json"
	"fmt"
	"sort"

	"github.com/google/jsonschema-go/jsonschema"
)

type Tool struct {
	Name         string         `json:"name"`
	Description  string         `json:"description"`
	InputSchema  map[string]any `json:"inputSchema"`
	OutputSchema any            `json:"outputSchema,omitempty"`
	validator    *jsonschema.Resolved
}
type Domain struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Tools       []Tool `json:"tools"`
}

func str(description string) map[string]any {
	return map[string]any{"type": "string", "description": description, "minLength": 1, "pattern": `\S`}
}
func num(description string, minimum int) map[string]any {
	return map[string]any{"type": "integer", "description": description, "minimum": minimum}
}
func boolean(description string) map[string]any {
	return map[string]any{"type": "boolean", "description": description}
}
func choice(values ...string) map[string]any { return map[string]any{"type": "string", "enum": values} }
func props(parts ...map[string]any) map[string]any {
	out := map[string]any{}
	for _, part := range parts {
		for key, value := range part {
			out[key] = value
		}
	}
	return out
}
func tool(name, description string, properties map[string]any, required ...string) Tool {
	if required == nil {
		required = []string{}
	}
	schema := map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}
	raw, _ := json.Marshal(schema)
	var s jsonschema.Schema
	if err := json.Unmarshal(raw, &s); err != nil {
		panic(err)
	}
	validator, err := s.Resolve(nil)
	if err != nil {
		panic(err)
	}
	return Tool{Name: name, Description: description, InputSchema: schema, validator: validator}
}

var page = map[string]any{"limit": num("Maximum items; default 20", 1), "offset": num("Pagination offset; default 0", 0)}
var memoryFilters = map[string]any{"scope": choice("user", "biz_role", "skill_comment"), "owner": str("Memory owner"), "topic": str("Topic"), "skill_name": str("Skill name")}
var board = map[string]any{"project_id": num("Project board; omit for the current conversation board", 1)}
var taskID = map[string]any{"task_id": num("Task ID", 1)}
var assignment = map[string]any{"assignee_type": choice("agent", "user"), "assignee_name": str("Agent name or human member username"), "solution_id": str("Optional agent solution"), "biz_role_id": str("Optional agent role; do not infer it from agent name")}
var fields = map[string]any{"title": str("Task title"), "description": map[string]any{"type": "string", "description": "Self-contained task context, inputs, constraints, deliverables and acceptance"}}
var historical = map[string]any{"session_id": str("Historical session ID")}
var dates = map[string]any{"from": str("First activity date (updated_at), YYYY-MM-DD"), "to": str("Last activity date (updated_at), YYYY-MM-DD")}
var bgID = map[string]any{"task_id": str("Background command ID returned by BgBash")}
var scheduleID = map[string]any{"task_id": str("Scheduled task ID returned by create/list or the current scheduled-task context")}
var scheduleFields = map[string]any{
	"title": str("User-readable task title"), "description": str("What this task checks or does"),
	"script":   str("Optional Bash check; omit to wake the agent at every trigger. Exit 0: do not wake agent; any nonzero exit, timeout or launch failure: wake agent. Output concrete facts. Business deduplication belongs in the script."),
	"prompt":   str("Self-contained work to do when awakened. For one-time work, say to stop this task with platform:schedule/stop after completion. No ask user question in unattended runs."),
	"cron":     str("5-field cron; minimum interval 30 minutes. Tasks expire after 7 days; there must be an occurrence before expiry."),
	"timezone": str("IANA timezone; default Asia/Shanghai"),
	"workdir":  str("Absolute sandbox working directory; defaults to current workspace"),
}

var Catalog = []Domain{
	{"media", "平台图片与视频生成；模型以当前用户目录为准。提交只执行一次，视频由智能体自主查询并交付持久附件", []Tool{
		tool("models", "Read the current user's available image/video models. Never guess model IDs or substitute a different model.", map[string]any{}),
		tool("image_generate", "Generate one image and save it in the current sandbox as a persistent attachment. Do not retry automatically after a timeout; the request may have been accepted.", map[string]any{"model": str("Exact image model ID from models"), "prompt": str("Image description"), "size": str("Size supported by selected model"), "watermark": boolean("Include watermark")}, "model", "prompt"),
		tool("image_query", "Recover an existing image request by request_id, including after access was revoked or saving failed. Never resubmit generation to recover an accepted request.", map[string]any{"request_id": str("Original Gateway image request_id from history")}, "request_id"),
		tool("video_submit", "Submit a video once. Return a durable task reference; later call video_query yourself using that task_id. No background polling or automatic resubmission.", map[string]any{"model": str("Exact video model ID from models"), "prompt": str("Video description"), "duration": num("Seconds", 1), "ratio": str("Aspect ratio"), "resolution": str("Resolution"), "watermark": boolean("Include watermark")}, "model", "prompt"),
		tool("video_query", "Query an existing task as its owner, including after new-generation access was revoked. Pending/failed queries must never cause resubmission. A successful result is saved as a persistent sandbox attachment; publish it using the host's message/attachment tool.", map[string]any{"task_id": str("Original Gateway task ID from video_submit/history")}, "task_id"),
	}},
	{"pack", "Customize the user's BA interface without changing agent capabilities; read current profile, hide or restore items in the current style", []Tool{
		tool("pack_profile_read", "Read the current skin and IDs of entries enabled by the deployment. Hiding a view does not disable the agent's tools.", map[string]any{}),
		tool("pack_layout_apply", "Hide or restore entries allowed by the deployment, including entries hidden by the current skin. Read adjustments from pack_profile_read first. Invalid operations fail without writing. This only changes the interface, not tool capabilities.", map[string]any{"ops": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{"op": choice("hide", "show"), "target": str("Adjustable item ID from profile.adjustments")}, "required": []string{"op", "target"}}}}, "ops"),
		tool("pack_miniapp_set_hidden", "Hide or restore a miniapp opened by the deployment for the current user. Read profile.miniapps first. Hiding pauses automatic processing for this user and keeps data and conversations.", map[string]any{"name": str("Miniapp name from profile.miniapps"), "hidden": boolean("Hide the miniapp when true")}, "name", "hidden"),
		tool("pack_reset", "Return to the deployment's default skin (Clean if none is configured) and clear that skin's personal layout overrides. Keep conversations and data. If a skin is enforced by the deployment, keep it and preserve the previous personal selection.", map[string]any{}),
	}},
	{"feedback", "用户问题反馈：代替用户向支持团队提交产品问题；先收集可复现证据，只提交一次", []Tool{
		tool("create", "Submit a feedback thread for the current user. Only call after the user agrees to report the problem. The first line is a one-sentence summary and becomes the title; then include reproduction steps, expected and actual behavior, exact error text and impact, and end with one short line that this report was organized by the assistant for the user. Attach screenshots from the sandbox when they show the problem; never claim an image that does not exist. Never retry after success and never create duplicate reports.", props(map[string]any{"description": map[string]any{"type": "string", "description": "Detailed problem report; the first line becomes the title", "minLength": 1, "maxLength": 8000, "pattern": `\S`}, "page_url": str("Page URL where the problem happened; a full http(s) URL"), "images": map[string]any{"type": "array", "description": "Screenshot file paths in the current sandbox; JPG, PNG, GIF or WEBP up to 10MB each", "maxItems": 5, "items": str("Sandbox image file path")}}), "description"),
	}},
	{"schedule", "Arrange scheduled sandbox work, check scripts and wake an agent only when needed; manage all tasks across conversations", []Tool{
		tool("create", "Create a task for the next 7 days using the current business role and skill snapshot. Return title, first execution, expiry and task ID. Overlapping runs are allowed.", scheduleFields, "title", "prompt", "cron"),
		tool("list", "List scheduled task summaries, including stopped/expired tasks. Use get for the full script and work instructions", map[string]any{}),
		tool("get", "Read a scheduled task", scheduleID, "task_id"),
		tool("update", "Update task content or schedule; does not extend expiry", props(scheduleID, scheduleFields), "task_id"),
		tool("stop", "Stop future triggers only; keep current executions and history", scheduleID, "task_id"),
		tool("start", "Resume future triggers before expiry; does not extend expiry", scheduleID, "task_id"),
		tool("renew", "Extend for 7 days only when the user explicitly asks to continue", scheduleID, "task_id"),
		tool("delete", "Remove a task from active work, retaining execution history; current runs continue", scheduleID, "task_id"),
		tool("runs", "List up to 10 prior execution summaries. Increase offset for earlier history; supply run_id to read full script output for one execution.", props(scheduleID, map[string]any{"offset": num("Number of newest executions to skip", 0), "run_id": str("Read one specific execution instead of a page")}), "task_id"),
	}},
	{"files", "Read and write UTF-8 text in the current user's sandbox", []Tool{
		fileTool("readFile", "Read a complete UTF-8 text file, at most 1 MiB; use a Skill MCP for larger datasets", map[string]any{"path": str("Sandbox file path")}, map[string]any{"path": str("Resolved sandbox path"), "content": map[string]any{"type": "string"}}, "path"),
		fileTool("writeFile", "Write UTF-8 text, at most 1 MiB, using current session file permissions", map[string]any{"path": str("Sandbox file path"), "content": map[string]any{"type": "string"}}, map[string]any{"path": str("Resolved sandbox path"), "bytes_written": num("UTF-8 bytes written", 0)}, "path", "content"),
	}},
	{"code", "Code Mode: bind Skill Python stdio MCP packages for typed program calls", []Tool{
		tool("attach_skill", "Bind a Skill package from its absolute sandbox directory. Read its mcp.json, prepare dependencies using its declared launch command and discover real input/output schemas. Returned tools are searchable and callable through code_mode_run or lazy_tool_run. Only stdio packages are supported here.", map[string]any{"skill_path": str("Absolute sandbox directory containing SKILL.md and mcp.json")}, "skill_path"),
	}},
	{"memory", "Search, read and save user preferences and experience", []Tool{
		tool("search", "Search enabled memories; disabled/unsubscribed shared memories are excluded by default", props(page, memoryFilters, map[string]any{"query": str("Keywords"), "include_disabled": boolean("Include disabled/unsubscribed memories")}), "query"),
		tool("list", "List memories for audit; disabled status must be respected", props(page, memoryFilters)),
		tool("get", "Read one memory", map[string]any{"id": num("Memory ID", 1)}, "id"),
		tool("write", "Save a new memory; does not replace or disable an old memory", props(memoryFilters, map[string]any{"content": str("Memory content"), "type": choice("feedback", "experience"), "write_reason": str("Reason for saving")}), "content", "type"),
	}},
	{"history", "Find prior conversations and their files", []Tool{
		tool("list", "List historical conversations", props(page, dates)),
		tool("search", "Search conversation titles and content", props(page, dates, map[string]any{"query": str("Search text")}), "query"),
		tool("history", "Read projected conversation history; default latest 50 messages", props(historical, map[string]any{"max_messages": num("Maximum recent messages", 1)}), "session_id"),
		tool("files", "List a historical conversation workspace directory", props(historical, map[string]any{"path": str("Workspace-relative directory; omit for root")}), "session_id"),
		tool("find_file", "Find filenames across recent conversations; bounded scan", props(dates, map[string]any{"pattern": str("Filename glob"), "session_limit": num("Maximum conversations to scan; default 20", 1)}), "pattern"),
	}},
	{"kanban", "Assign, inspect and accept background agent or human tasks", []Tool{
		tool("list", "List cards; does not create an empty board", board),
		tool("get", "Read a card", props(board, taskID), "task_id"),
		tool("create", "Create and assign a task; agent tasks are scheduled automatically", props(board, fields, assignment), "title", "assignee_type", "assignee_name"),
		tool("update", "Update card fields. Agent tasks end automatically; archive an ended task after reviewing its result. Human tasks can be updated manually", props(board, taskID, fields, assignment, map[string]any{"status": choice("todo", "running", "ended", "archive")}), "task_id"),
		tool("stop", "Stop an agent task dispatched by this conversation; does not undo files", props(board, taskID), "task_id"),
		tool("project_current", "Read the current board; does not create it", map[string]any{}),
		tool("project_get", "Read project metadata", board, "project_id"),
		tool("project_members", "List project members and their usernames", board),
	}},
	{"room", "Read and speak in the current collaboration space, inspect shared files and present them", []Tool{
		tool("read", "Read collaboration messages", map[string]any{"after": num("Only sequences after this value", 0), "limit": num("Maximum messages; default 50", 1)}),
		tool("say", "Post a message in the collaboration space", map[string]any{"text": str("Message"), "in_reply_to_seq": num("Sequence being answered", 1), "mentions": map[string]any{"type": "array", "items": str("Member ID from read output")}}, "text"),
		tool("files_list", "List collaboration files", map[string]any{}),
		tool("files_show", "Present a shared file on everyone's stage, or clear the stage", map[string]any{"name": str("Shared filename"), "clear": boolean("Clear the shared stage")}),
	}},
	{"topic", "List shared assets of the current topic", []Tool{tool("files_list", "List topic assets and submission notes", map[string]any{})}},
	{"ports", "Manage stable ports for the current application", []Tool{
		tool("list", "List current application's port leases", map[string]any{}),
		tool("acquire", "Allocate a stable port for one service", map[string]any{}),
		tool("release", "Release a port no longer used by this application", map[string]any{"port": num("Port", 1)}, "port"),
	}},
	{"project", "Save current work as an application project", []Tool{tool("create", "Create a project in a new directory that does not exist yet, then switch the current workspace. A plain conversation must confirm with the user first and pass upgrade_solution=true", props(map[string]any{"upgrade_solution": boolean("Set true only after the user agreed to upgrade this conversation into a software-factory session")}, map[string]any{"path": str("Explicit project path using a business name; the directory must not exist yet"), "name": str("Project name")}), "path")}},
	{"background", "Observe and stop background commands created by BgBash", []Tool{
		tool("list", "List this conversation's background commands", map[string]any{}),
		tool("status", "Read background command status", bgID, "task_id"),
		tool("logs", "Read recent command output", props(bgID, map[string]any{"tail": num("Recent lines; default 80", 0)}), "task_id"),
		tool("stop", "Stop a background command", bgID, "task_id"),
	}},
	{"ui", "Show a page or workspace HTML in the conversation or preview pane", []Tool{tool("show", "Display exactly one URL or workspace HTML file; URL defaults to preview, HTML defaults to inline", map[string]any{"url": str("HTTP(S) URL"), "html_path": str("Workspace HTML file"), "target": choice("inline", "preview"), "title": str("Display title"), "height": num("Inline height; default 240", 1)})}},
}

func fileTool(name, description string, input, output map[string]any, required ...string) Tool {
	t := tool(name, description, input, required...)
	keys := []string{}
	for key := range output {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	t.OutputSchema = map[string]any{"type": "object", "properties": output, "required": keys, "additionalProperties": false}
	return t
}

func Inspect(domain string) (Domain, error) {
	for _, d := range Catalog {
		if d.Name == domain {
			return d, nil
		}
	}
	return Domain{}, fmt.Errorf("未知平台能力: %s", domain)
}
func Validate(domain, name string, args map[string]any) error {
	d, err := Inspect(domain)
	if err != nil {
		return err
	}
	for _, t := range d.Tools {
		if t.Name == name {
			if args == nil {
				args = map[string]any{}
			}
			return t.validator.Validate(args)
		}
	}
	return fmt.Errorf("未知平台工具: %s.%s", domain, name)
}

package cmd

import (
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// envSessionID 是沙盒里当前会话 ID 的环境变量名，后端自动注入。
const envSessionID = "BLADE_SESSION_ID"

// currentSessionID 读取并校验当前会话 ID——被多个命令组共用（kanban/project/skill/
// browser/validate/port/bg），放在 session.go 而不是某个具体命令的文件里。
func currentSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv(envSessionID))
	if sessionID == "" {
		return "", client.NewInputError("%s 未设置；请在 Blade Agent 会话沙盒内运行 blade", envSessionID)
	}
	return sessionID, nil
}

type sessionItem struct {
	ID        string `json:"id"`
	Intent    string `json:"intent"`
	Status    string `json:"status"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type sessionListResp struct {
	Items                 []sessionItem `json:"items"`
	Total                 int           `json:"total"`
	ContentMatchTruncated bool          `json:"content_match_truncated,omitempty"`
}

type searchMatchSnippet struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type searchMatch struct {
	Field   string              `json:"field"`
	Snippet *searchMatchSnippet `json:"snippet,omitempty"`
}

type sessionSearchItem struct {
	sessionItem
	Match searchMatch `json:"match"`
}

type sessionSearchResp struct {
	Items                 []sessionSearchItem `json:"items"`
	Total                 int                 `json:"total"`
	ContentMatchTruncated bool                `json:"content_match_truncated,omitempty"`
}

type fileEntry struct {
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	IsDir     bool     `json:"is_dir"`
	CreatedAt float64  `json:"created_at"`
	Tags      []string `json:"tags"`
}

type findFileItem struct {
	SessionID string `json:"session_id"`
	Intent    string `json:"intent"`
	Path      string `json:"path"`
}

type findFileResp struct {
	Items []findFileItem `json:"items"`
	Total int            `json:"total"`
}

type copyFileResp struct {
	Path string `json:"path"`
}

func newSessionCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "session",
		Short: "历史会话：列举、搜索、上传、查看和下载 workspace 文件",
	}
	c.AddCommand(newSessionListCmd())
	c.AddCommand(newSessionSearchCmd())
	c.AddCommand(newSessionHistoryCmd())
	c.AddCommand(newSessionFilesCmd())
	c.AddCommand(newSessionFindFileCmd())
	c.AddCommand(newSessionCopyFileCmd())
	c.AddCommand(newSessionUploadCmd())
	c.AddCommand(newSessionUploadSkillCmd())
	c.AddCommand(newSessionTreeCmd())
	c.AddCommand(newSessionCopyDirCmd())
	return c
}

type historyToolCall struct {
	ID       string `json:"id"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type historyNode struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind"`
	Role       string            `json:"role"`
	Timestamp  string            `json:"timestamp"`
	Preview    string            `json:"preview"`
	Content    any               `json:"content"`
	ToolCalls  []historyToolCall `json:"tool_calls"`
	ToolCallID string            `json:"tool_call_id,omitempty"`
}

type sessionHistoryResp struct {
	SessionID string        `json:"session_id"`
	Intent    string        `json:"intent,omitempty"`
	Nodes     []historyNode `json:"nodes"`
}

func newSessionHistoryCmd() *cobra.Command {
	var maxMessages int
	c := &cobra.Command{
		Use:   "history <session-id>",
		Short: "读取指定会话的对话历史",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if maxMessages < 0 {
				return fmt.Errorf("--max 不能为负数")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp sessionHistoryResp
			if err := cli.Get("/api/sessions/"+pathEscape(args[0])+"/history", nil, &resp); err != nil {
				return err
			}
			resp.SessionID = args[0]
			if maxMessages > 0 && len(resp.Nodes) > maxMessages {
				resp.Nodes = resp.Nodes[len(resp.Nodes)-maxMessages:]
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSessionHistory)
		},
	}
	c.Flags().IntVar(&maxMessages, "max", 50, "返回最近 N 条消息，0 表示不限制")
	return c
}

func renderSessionHistory(data any) string {
	resp, ok := data.(sessionHistoryResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Nodes) == 0 {
		return "no history found\n"
	}
	var b strings.Builder
	for _, node := range resp.Nodes {
		ts := node.Timestamp
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			ts = t.Format("2006-01-02 15:04:05")
		}
		header := node.Role
		if header == "" {
			header = node.Kind
		}
		fmt.Fprintf(&b, "[%s @ %s]\n", header, ts)
		content := stringifyContent(node.Content)
		if strings.TrimSpace(content) != "" {
			b.WriteString(content)
			if !strings.HasSuffix(content, "\n") {
				b.WriteString("\n")
			}
		}
		for _, tc := range node.ToolCalls {
			fmt.Fprintf(&b, "  -> %s(%s)\n", tc.Function.Name, oneLine(tc.Function.Arguments, 200))
		}
		b.WriteString("\n")
	}
	return b.String()
}

func stringifyContent(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []any:
		var parts []string
		for _, item := range x {
			if m, ok := item.(map[string]any); ok {
				if text, ok := m["text"].(string); ok {
					parts = append(parts, text)
					continue
				}
			}
			parts = append(parts, fmt.Sprintf("%v", item))
		}
		return strings.Join(parts, "\n")
	default:
		return fmt.Sprintf("%v", v)
	}
}

func newSessionListCmd() *cobra.Command {
	var from, to string
	var limit, offset int
	c := &cobra.Command{
		Use:   "list",
		Short: "列出历史会话",
		Example: `blade session list
blade session list --from 2025-05-01 --to 2025-05-25`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if limit < 1 {
				return fmt.Errorf("--limit 必须是正整数")
			}
			if offset < 0 {
				return fmt.Errorf("--offset 不能为负数")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			fetchLimit := limit
			if hasDateFilter(from, to) && fetchLimit < 200 {
				fetchLimit = 200
			}
			var resp sessionListResp
			q := map[string]string{"limit": strconv.Itoa(fetchLimit), "offset": strconv.Itoa(offset)}
			if err := cli.Get("/api/sessions", q, &resp); err != nil {
				return err
			}
			items, err := filterSessionsByDate(resp.Items, from, to)
			if err != nil {
				return err
			}
			if len(items) > limit {
				items = items[:limit]
			}
			resp.Items = items
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSessionList)
		},
	}
	c.Flags().StringVar(&from, "from", "", "起始日期 YYYY-MM-DD")
	c.Flags().StringVar(&to, "to", "", "结束日期 YYYY-MM-DD")
	c.Flags().IntVar(&limit, "limit", 20, "返回条数上限")
	c.Flags().IntVar(&offset, "offset", 0, "翻页起点")
	return c
}

func newSessionSearchCmd() *cobra.Command {
	var from, to string
	var limit int
	c := &cobra.Command{
		Use:   "search <query>",
		Short: "搜索历史会话",
		Example: `blade session search "PPT 演示文稿"
blade session search "年度报告" --from 2025-05-01
blade session search "PPT" --json --jq '.items[] | {id, intent}'`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if limit < 1 {
				return fmt.Errorf("--limit 必须是正整数")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			fetchLimit := limit
			if hasDateFilter(from, to) && fetchLimit < 200 {
				fetchLimit = 200
			}
			var resp sessionSearchResp
			q := map[string]string{"q": args[0], "limit": strconv.Itoa(fetchLimit), "offset": "0"}
			if err := cli.Get("/api/sessions", q, &resp); err != nil {
				return err
			}
			items, err := filterSearchSessionsByDate(resp.Items, from, to)
			if err != nil {
				return err
			}
			if len(items) > limit {
				items = items[:limit]
			}
			resp.Items = items
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSessionSearch)
		},
	}
	c.Flags().StringVar(&from, "from", "", "起始日期 YYYY-MM-DD")
	c.Flags().StringVar(&to, "to", "", "结束日期 YYYY-MM-DD")
	c.Flags().IntVar(&limit, "limit", 20, "返回条数上限")
	return c
}

func newSessionFilesCmd() *cobra.Command {
	var dir string
	c := &cobra.Command{
		Use:   "files <session-id>",
		Short: "列出会话文件",
		Example: `blade session files abc12345
blade session files abc12345 --dir output/`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var entries []fileEntry
			if err := cli.Get(sessionLSPath(args[0], dir), nil, &entries); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), entries, renderSessionFiles)
		},
	}
	c.Flags().StringVar(&dir, "dir", "", "子目录路径")
	return c
}

func newSessionFindFileCmd() *cobra.Command {
	var from, to string
	var sessionLimit int
	c := &cobra.Command{
		Use:   "find-file <pattern>",
		Short: "按文件名搜索历史会话文件",
		Example: `blade session find-file "*.pptx"
blade session find-file "*.pptx" --from 2025-05-19 --to 2025-05-25
blade session find-file "*报告*"`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if sessionLimit < 1 {
				return fmt.Errorf("--session-limit 必须是正整数")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			fetchLimit := sessionLimit
			if hasDateFilter(from, to) && fetchLimit < 200 {
				fetchLimit = 200
			}
			var sessions sessionListResp
			if err := cli.Get("/api/sessions", map[string]string{"limit": strconv.Itoa(fetchLimit), "offset": "0"}, &sessions); err != nil {
				return err
			}
			filtered, err := filterSessionsByDate(sessions.Items, from, to)
			if err != nil {
				return err
			}
			if len(filtered) > sessionLimit {
				filtered = filtered[:sessionLimit]
			}
			resp, err := findFilesInSessions(cli, filtered, args[0])
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderFindFile)
		},
	}
	c.Flags().StringVar(&from, "from", "", "起始日期 YYYY-MM-DD")
	c.Flags().StringVar(&to, "to", "", "结束日期 YYYY-MM-DD")
	c.Flags().IntVar(&sessionLimit, "session-limit", 20, "最多扫描会话数")
	return c
}

func newSessionCopyFileCmd() *cobra.Command {
	var out string
	c := &cobra.Command{
		Use:   "copy-file <session-id> <file-path>",
		Short: "复制历史会话文件到本地",
		Example: `blade session copy-file abc12345 "output/年度报告.pptx"
blade session copy-file abc12345 "output/年度报告.pptx" --out ./report.pptx`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			target, err := deduplicateOutputPath(out, args[1])
			if err != nil {
				return err
			}
			if err := downloadToFile(cli, sessionFilePath(args[0], args[1]), target); err != nil {
				return err
			}
			abs, err := filepath.Abs(target)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), copyFileResp{Path: abs}, renderCopyFile)
		},
	}
	c.Flags().StringVar(&out, "out", "", "输出路径")
	return c
}

type binaryGetter interface {
	Get(path string, query map[string]string, out any) error
}

func findFilesInSessions(cli binaryGetter, sessions []sessionItem, pattern string) (findFileResp, error) {
	resp := findFileResp{}
	for _, s := range sessions {
		if err := walkSessionFiles(cli, s, "", pattern, &resp); err != nil {
			return resp, err
		}
	}
	resp.Total = len(resp.Items)
	return resp, nil
}

func walkSessionFiles(cli binaryGetter, s sessionItem, dir, pattern string, resp *findFileResp) error {
	var entries []fileEntry
	if err := cli.Get(sessionLSPath(s.ID, dir), nil, &entries); err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir {
			if err := walkSessionFiles(cli, s, entry.Path, pattern, resp); err != nil {
				return err
			}
			continue
		}
		matched, err := filepath.Match(pattern, entry.Name)
		if err != nil {
			return err
		}
		if matched {
			resp.Items = append(resp.Items, findFileItem{SessionID: s.ID, Intent: s.Intent, Path: entry.Path})
		}
	}
	return nil
}

func sessionLSPath(sessionID, dir string) string {
	base := "/api/sessions/" + pathEscape(sessionID) + "/ls/"
	dir = strings.Trim(strings.TrimSpace(dir), "/")
	if dir == "" {
		return base
	}
	return base + escapePathSegments(dir)
}

func sessionFilePath(sessionID, filePath string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/files/" + escapePathSegments(strings.TrimLeft(filePath, "/"))
}

func escapePathSegments(p string) string {
	parts := strings.Split(p, "/")
	for i, part := range parts {
		parts[i] = pathEscape(part)
	}
	return strings.Join(parts, "/")
}

func pathEscape(s string) string {
	return url.PathEscape(path.Clean("/" + s)[1:])
}

func hasDateFilter(from, to string) bool {
	return strings.TrimSpace(from) != "" || strings.TrimSpace(to) != ""
}

func filterSessionsByDate(items []sessionItem, from, to string) ([]sessionItem, error) {
	fromTime, toTime, err := parseDateRange(from, to)
	if err != nil {
		return nil, err
	}
	if fromTime == nil && toTime == nil {
		return items, nil
	}
	filtered := make([]sessionItem, 0, len(items))
	for _, item := range items {
		t, err := time.Parse(time.RFC3339, item.UpdatedAt)
		if err != nil {
			return nil, fmt.Errorf("parse updated_at for session %s: %w", item.ID, err)
		}
		if inDateRange(t, fromTime, toTime) {
			filtered = append(filtered, item)
		}
	}
	return filtered, nil
}

func filterSearchSessionsByDate(items []sessionSearchItem, from, to string) ([]sessionSearchItem, error) {
	fromTime, toTime, err := parseDateRange(from, to)
	if err != nil {
		return nil, err
	}
	if fromTime == nil && toTime == nil {
		return items, nil
	}
	filtered := make([]sessionSearchItem, 0, len(items))
	for _, item := range items {
		t, err := time.Parse(time.RFC3339, item.UpdatedAt)
		if err != nil {
			return nil, fmt.Errorf("parse updated_at for session %s: %w", item.ID, err)
		}
		if inDateRange(t, fromTime, toTime) {
			filtered = append(filtered, item)
		}
	}
	return filtered, nil
}

func parseDateRange(from, to string) (*time.Time, *time.Time, error) {
	var fromTime, toTime *time.Time
	if strings.TrimSpace(from) != "" {
		t, err := time.Parse("2006-01-02", from)
		if err != nil {
			return nil, nil, fmt.Errorf("invalid --from date, expected YYYY-MM-DD: %w", err)
		}
		fromTime = &t
	}
	if strings.TrimSpace(to) != "" {
		t, err := time.Parse("2006-01-02", to)
		if err != nil {
			return nil, nil, fmt.Errorf("invalid --to date, expected YYYY-MM-DD: %w", err)
		}
		t = t.Add(24 * time.Hour).Add(-time.Nanosecond)
		toTime = &t
	}
	return fromTime, toTime, nil
}

func inDateRange(t time.Time, from, to *time.Time) bool {
	t = t.UTC()
	if from != nil && t.Before(*from) {
		return false
	}
	if to != nil && t.After(*to) {
		return false
	}
	return true
}

func relativeTime(t time.Time) string {
	d := time.Since(t)
	if d < time.Minute {
		return "just now"
	}
	if d < time.Hour {
		return fmt.Sprintf("%d minutes ago", int(d.Minutes()))
	}
	if d < 24*time.Hour {
		return fmt.Sprintf("%d hours ago", int(d.Hours()))
	}
	if d < 7*24*time.Hour {
		return fmt.Sprintf("%d days ago", int(d.Hours()/24))
	}
	return t.Format("2006-01-02")
}

func deduplicateOutputPath(out, sourcePath string) (string, error) {
	target := strings.TrimSpace(out)
	if target == "" {
		target = filepath.Base(filepath.Clean(sourcePath))
	}
	target = filepath.Clean(target)
	if !filepath.IsAbs(target) && (target == ".." || strings.HasPrefix(target, ".."+string(filepath.Separator))) {
		return "", fmt.Errorf("--out must stay within the current directory unless it is an absolute path")
	}
	info, err := os.Stat(target)
	if err == nil && info.IsDir() {
		target = filepath.Join(target, filepath.Base(filepath.Clean(sourcePath)))
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	dir := filepath.Dir(target)
	ext := filepath.Ext(target)
	base := strings.TrimSuffix(filepath.Base(target), ext)
	candidate := target
	for i := 1; ; i++ {
		if _, err := os.Stat(candidate); os.IsNotExist(err) {
			return candidate, nil
		} else if err != nil {
			return "", err
		}
		candidate = filepath.Join(dir, fmt.Sprintf("%s_%d%s", base, i, ext))
	}
}

func renderSessionList(data any) string {
	resp, ok := data.(sessionListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "no sessions found\n"
	}
	var b strings.Builder
	for _, item := range resp.Items {
		t, _ := time.Parse(time.RFC3339, item.UpdatedAt)
		fmt.Fprintf(&b, "%s [%s] %s\n  updated: %s\n", shortID(item.ID), item.Status, truncate(item.Intent, 60), relativeTime(t))
	}
	return b.String()
}

func renderSessionSearch(data any) string {
	resp, ok := data.(sessionSearchResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "no sessions found\n"
	}
	var b strings.Builder
	for _, item := range resp.Items {
		t, _ := time.Parse(time.RFC3339, item.UpdatedAt)
		fmt.Fprintf(&b, "%s [%s] %s\n  updated: %s  match: %s", shortID(item.ID), item.Status, truncate(item.Intent, 60), relativeTime(t), item.Match.Field)
		if item.Match.Snippet != nil && strings.TrimSpace(item.Match.Snippet.Text) != "" {
			fmt.Fprintf(&b, "  snippet: %s", oneLine(item.Match.Snippet.Text, 100))
		}
		b.WriteString("\n")
	}
	if resp.ContentMatchTruncated {
		b.WriteString("content search truncated; narrow the query or time range\n")
	}
	return b.String()
}

func renderSessionFiles(data any) string {
	entries, ok := data.([]fileEntry)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(entries) == 0 {
		return "no files found\n"
	}
	var b strings.Builder
	for _, entry := range entries {
		kind := "file"
		if entry.IsDir {
			kind = "dir"
		}
		t := time.Unix(int64(entry.CreatedAt), 0)
		fmt.Fprintf(&b, "%s  %s  %s", entry.Name, kind, relativeTime(t))
		if len(entry.Tags) > 0 {
			fmt.Fprintf(&b, "  tags: %s", strings.Join(entry.Tags, ","))
		}
		b.WriteString("\n")
	}
	return b.String()
}

func renderFindFile(data any) string {
	resp, ok := data.(findFileResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "no files found\n"
	}
	var b strings.Builder
	for _, item := range resp.Items {
		fmt.Fprintf(&b, "%s/%s  (%s)\n", shortID(item.SessionID), item.Path, truncate(item.Intent, 40))
	}
	return b.String()
}

func renderCopyFile(data any) string {
	resp, ok := data.(copyFileResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf("copied to: %s\n", resp.Path)
}

func shortID(id string) string {
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

func truncate(s string, limit int) string {
	if utf8.RuneCountInString(s) <= limit {
		return s
	}
	r := []rune(s)
	return string(r[:limit])
}

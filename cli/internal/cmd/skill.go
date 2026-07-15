package cmd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 技能工具首次执行包含依赖安装，可能耗时数分钟，超时按请求放宽。
const (
	skillUseTimeout     = 60 * time.Second
	skillUpdateTimeout  = 60 * time.Second
	skillRunTimeout     = 10 * time.Minute
	skillPublishTimeout = 90 * time.Second
)

type skillSearchRequest struct {
	Query string `json:"q"`
	Limit int    `json:"limit,omitempty"`
}

type skillSummary struct {
	SkillID     string `json:"skill_id"`
	DisplayName string `json:"display_name"`
	Description string `json:"description"`
}

type skillSearchResp struct {
	Results []skillSummary `json:"results"`
	Hint    string         `json:"hint,omitempty"`
}

type skillUseRequest struct {
	Skill string `json:"skill"`
}

type skillToolSummary struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Signature   any    `json:"signature"`
}

type skillUseResp struct {
	SkillID         string             `json:"skill_id"`
	Description     string             `json:"description"`
	Content         string             `json:"content"`
	SkillTree       json.RawMessage    `json:"skill_tree,omitempty"`
	WorkspaceMemory string             `json:"workspace_memory,omitempty"`
	Tools           []skillToolSummary `json:"tools,omitempty"`
	Candidates      []skillSummary     `json:"candidates,omitempty"`
}

type skillUpdateResp struct {
	Updated     bool   `json:"updated"`
	SkillID     string `json:"skill_id"`
	Description string `json:"description"`
}

type skillRunRequest struct {
	Skill string         `json:"skill"`
	Tool  string         `json:"tool"`
	Args  map[string]any `json:"args"`
}

type skillRunResp struct {
	SkillID    string          `json:"skill_id"`
	ToolName   string          `json:"tool_name"`
	Result     json.RawMessage `json:"result,omitempty"`
	ResultFile string          `json:"result_file,omitempty"`
	Preview    string          `json:"preview,omitempty"`
	Candidates []skillSummary  `json:"candidates,omitempty"`
}

type skillPublishRequest struct {
	Org string `json:"org"`
}

type skillPublishResp struct {
	Success bool   `json:"success"`
	SkillID string `json:"skill_id"`
}

type skillOrgOption struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	Kind        string `json:"kind"`
	IsMine      bool   `json:"is_mine"`
}

type skillOrgListResp struct {
	Orgs       []string         `json:"orgs"`
	OrgOptions []skillOrgOption `json:"org_options,omitempty"`
}

func newSkillCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "skill",
		Short: "技能：搜索、读取、更新、执行、发布技能",
	}
	c.AddCommand(newSkillSearchCmd())
	c.AddCommand(newSkillUseCmd())
	c.AddCommand(newSkillUpdateCmd())
	c.AddCommand(newSkillRunCmd())
	c.AddCommand(newSkillOrgsCmd())
	c.AddCommand(newSkillPublishCmd())
	return c
}

func newSkillUpdateCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "update <skill-id>",
		Short:   "将当前会话中的指定技能更新到 Blade Hub 最新版",
		Example: `blade skill update organization/data-analysis`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill := strings.TrimSpace(args[0])
			if skill == "" {
				return client.NewInputError("skill 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillUpdateResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/skills:update",
				skillUseRequest{Skill: skill},
				&resp,
				skillUpdateTimeout,
			); err != nil {
				return err
			}
			return format.Render(
				os.Stdout, currentFormatOptions(), resp, renderSkillUpdate,
			)
		},
	}
}

func newSkillSearchCmd() *cobra.Command {
	var limit int
	c := &cobra.Command{
		Use:     "search <query>",
		Short:   "按关键词搜索已安装技能",
		Example: `blade skill search "数据分析 报表 图表"`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			query := strings.TrimSpace(args[0])
			if query == "" {
				return client.NewInputError("query 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillSearchResp
			if err := cli.Post(
				"/api/sessions/"+pathEscape(sessionID)+"/skills:search",
				skillSearchRequest{Query: query, Limit: limit},
				&resp,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillSearch)
		},
	}
	c.Flags().IntVar(&limit, "limit", 0, "最多返回条数（默认由服务端决定）")
	return c
}

func newSkillUseCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "use <skill-id-or-query>",
		Short:   "读取技能：返回技能全文与工具清单（找不到时自动按关键词搜索）",
		Example: `blade skill use data-analysis`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill := strings.TrimSpace(args[0])
			if skill == "" {
				return client.NewInputError("skill 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillUseResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/skills:use",
				skillUseRequest{Skill: skill},
				&resp,
				skillUseTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillUse)
		},
	}
}

func newSkillRunCmd() *cobra.Command {
	var argsJSON string
	c := &cobra.Command{
		Use:     "run <skill-id> <tool-name> --args '<json>'",
		Short:   "执行技能内的工具（首次执行含依赖安装，请为 Bash 设置充足超时）",
		Example: `blade skill run data-analysis analyze --args '{"file": "data.csv", "top_n": 5}'`,
		Args:    cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill := strings.TrimSpace(args[0])
			tool := strings.TrimSpace(args[1])
			if skill == "" || tool == "" {
				return client.NewInputError("skill 与 tool 不能为空")
			}
			toolArgs, err := parseToolArgs(argsJSON)
			if err != nil {
				return err
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillRunResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/skills:run-tool",
				skillRunRequest{Skill: skill, Tool: tool, Args: toolArgs},
				&resp,
				skillRunTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillRun)
		},
	}
	c.Flags().StringVar(&argsJSON, "args", "", "工具参数，JSON 对象（缺省为 {}）")
	return c
}

func newSkillPublishCmd() *cobra.Command {
	var org string
	c := &cobra.Command{
		Use:   "publish --org <organization>",
		Short: "发布当前会话 skill_data 到 Skill Hub",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			org = strings.TrimSpace(org)
			if org == "" {
				return client.NewInputError("--org 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillPublishResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/skill-publish",
				skillPublishRequest{Org: org},
				&resp,
				skillPublishTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillPublish)
		},
	}
	c.Flags().StringVar(&org, "org", "", "发布到的组织")
	return c
}

func newSkillOrgsCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "orgs",
		Short: "列出当前账号可发布 Skill 的组织 ID",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillOrgListResp
			if err := cli.Get("/api/registry/skills/orgs", nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillOrgs)
		},
	}
}

func parseToolArgs(raw string) (map[string]any, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return map[string]any{}, nil
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, client.NewInputError("--args 必须是合法的 JSON 对象: %v", err)
	}
	if parsed == nil {
		return nil, client.NewInputError("--args 必须是 JSON 对象，不能是 null")
	}
	return parsed, nil
}

func renderSkillSearch(data any) string {
	resp, ok := data.(skillSearchResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Results) == 0 {
		if resp.Hint != "" {
			return resp.Hint + "\n"
		}
		return "未找到匹配技能\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "找到 %d 个技能：\n", len(resp.Results))
	for _, item := range resp.Results {
		writeSkillSummary(&b, item)
	}
	b.WriteString("\n用 blade skill use <skill_id> 读取技能内容。\n")
	return b.String()
}

func renderSkillUse(data any) string {
	resp, ok := data.(skillUseResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Candidates) > 0 {
		var b strings.Builder
		fmt.Fprintf(&b, "匹配到 %d 个候选技能，请用准确的 skill_id 重试：\n", len(resp.Candidates))
		for _, item := range resp.Candidates {
			writeSkillSummary(&b, item)
		}
		return b.String()
	}
	var b strings.Builder
	fmt.Fprintf(&b, "技能：%s\n", resp.SkillID)
	if resp.Description != "" {
		fmt.Fprintf(&b, "描述：%s\n", resp.Description)
	}
	if len(resp.Tools) > 0 {
		fmt.Fprintf(&b, "\n包含 %d 个工具（用 blade skill run %s <tool> --args '<json>' 执行）：\n",
			len(resp.Tools), resp.SkillID)
		for _, tool := range resp.Tools {
			fmt.Fprintf(&b, "- %s%s\n", tool.Name, formatToolSignature(tool.Signature))
			if tool.Description != "" {
				fmt.Fprintf(&b, "  %s\n", tool.Description)
			}
		}
	}
	if resp.WorkspaceMemory != "" {
		fmt.Fprintf(&b, "\n相关记忆：\n%s\n", resp.WorkspaceMemory)
	}
	fmt.Fprintf(&b, "\n--- 技能内容 ---\n%s\n", resp.Content)
	return b.String()
}

func renderSkillUpdate(data any) string {
	resp, ok := data.(skillUpdateResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "已更新：%s\n", resp.SkillID)
	if resp.Description != "" {
		fmt.Fprintf(&b, "描述：%s\n", resp.Description)
	}
	fmt.Fprintf(&b, "下一步：blade skill use %s\n", resp.SkillID)
	return b.String()
}

func formatToolSignature(signature any) string {
	switch typed := signature.(type) {
	case nil:
		return ""
	case string:
		return typed
	case map[string]any, []any:
		raw, err := json.Marshal(typed)
		if err == nil {
			return "\n  参数 schema: " + string(raw)
		}
	}
	return "\n  参数 schema: " + fmt.Sprint(signature)
}

func renderSkillRun(data any) string {
	resp, ok := data.(skillRunResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	if len(resp.Candidates) > 0 {
		fmt.Fprintf(&b, "匹配到 %d 个候选技能，请用准确的 skill_id 重试：\n", len(resp.Candidates))
		for _, item := range resp.Candidates {
			writeSkillSummary(&b, item)
		}
		return b.String()
	}
	if resp.ResultFile != "" {
		fmt.Fprintf(&b, "结果较大，已写入文件：%s\n", resp.ResultFile)
		if resp.Preview != "" {
			fmt.Fprintf(&b, "预览：\n%s\n", resp.Preview)
		}
		return b.String()
	}
	b.WriteString(formatRawResult(resp.Result))
	return b.String()
}

func renderSkillPublish(data any) string {
	resp, ok := data.(skillPublishResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if !resp.Success {
		return "发布未完成\n"
	}
	if resp.SkillID == "" {
		return "发布成功\n"
	}
	return fmt.Sprintf("发布成功：%s\n", resp.SkillID)
}

func renderSkillOrgs(data any) string {
	resp, ok := data.(skillOrgListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	options := resp.OrgOptions
	if len(options) == 0 {
		for _, org := range resp.Orgs {
			options = append(options, skillOrgOption{ID: org, DisplayName: org})
		}
	}
	if len(options) == 0 {
		return "当前账号没有可发布的组织\n"
	}
	var b strings.Builder
	b.WriteString("可发布组织：\n")
	for _, item := range options {
		if item.ID == "" {
			continue
		}
		fmt.Fprintf(&b, "- id: %s", item.ID)
		if item.DisplayName != "" && item.DisplayName != item.ID {
			fmt.Fprintf(&b, "（%s）", item.DisplayName)
		}
		if item.Kind != "" {
			fmt.Fprintf(&b, " [%s]", item.Kind)
		}
		if item.IsMine {
			b.WriteString(" mine")
		}
		b.WriteString("\n")
	}
	b.WriteString("\n发布时使用：blade skill publish --org <id>\n")
	return b.String()
}

func formatRawResult(raw json.RawMessage) string {
	if len(raw) == 0 {
		return "(无输出)\n"
	}
	// 字符串结果直接展开，避免转义后的 JSON 字符串可读性差
	var asString string
	if err := json.Unmarshal(raw, &asString); err == nil {
		return asString + "\n"
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err == nil {
		return pretty.String() + "\n"
	}
	return string(raw) + "\n"
}

func writeSkillSummary(b *strings.Builder, item skillSummary) {
	fmt.Fprintf(b, "- %s", item.SkillID)
	if item.DisplayName != "" && item.DisplayName != item.SkillID {
		fmt.Fprintf(b, "（%s）", item.DisplayName)
	}
	b.WriteString("\n")
	if item.Description != "" {
		fmt.Fprintf(b, "  %s\n", item.Description)
	}
}

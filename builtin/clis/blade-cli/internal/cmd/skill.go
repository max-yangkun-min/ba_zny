package cmd

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const (
	skillUseTimeout     = 10 * time.Minute
	skillUpdateTimeout  = 10 * time.Minute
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
	Installed   bool   `json:"installed"`
}

type skillSearchResp struct {
	Results []skillSummary `json:"results"`
}

type skillUseRequest struct {
	Skill string `json:"skill"`
}

type skillInstallResp struct {
	Installed bool   `json:"installed"`
	SkillID   string `json:"skill_id"`
	Next      string `json:"next"`
}

type skillMCPRuntime struct {
	Type    string            `json:"type"`
	Alias   string            `json:"alias"`
	Command string            `json:"command"`
	Env     map[string]string `json:"env,omitempty"`
	Invoke  string            `json:"invoke"`
	URL     string            `json:"url,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

type skillUseResp struct {
	SkillID     string           `json:"skill_id"`
	Description string           `json:"description"`
	Path        string           `json:"path"`
	MCP         *skillMCPRuntime `json:"mcp,omitempty"`
	Candidates  []skillSummary   `json:"candidates,omitempty"`
}

type skillUpdateResp struct {
	Updated     bool             `json:"updated"`
	SkillID     string           `json:"skill_id"`
	Description string           `json:"description"`
	MCP         *skillMCPRuntime `json:"mcp,omitempty"`
	Candidates  []skillSummary   `json:"candidates,omitempty"`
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

var runMCP2CLI = func(args ...string) ([]byte, error) {
	return exec.Command("mcp2cli", args...).CombinedOutput()
}

func newHubCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "hub",
		Short: "Blade Hub：搜索、安装和发布远端资源",
	}
	c.AddCommand(newHubSkillCmd())
	c.AddCommand(newHubSolutionCmd())
	c.AddCommand(newTemplateCmd())
	return c
}

func newHubSkillCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "skill",
		Short: "在 Blade Hub 搜索、安装、加载、更新和发布 Skill",
	}
	c.AddCommand(newSkillSearchCmd())
	c.AddCommand(newSkillInstallCmd())
	c.AddCommand(newSkillUseCmd())
	c.AddCommand(newSkillUpdateCmd())
	c.AddCommand(newSkillOrgsCmd())
	c.AddCommand(newSkillPublishCmd())
	return c
}

func newSkillSearchCmd() *cobra.Command {
	var limit int
	c := &cobra.Command{
		Use:     "search <query>",
		Short:   "搜索 Blade Hub；已安装的相关 Skill 优先",
		Example: `blade hub skill search "数据分析 报表 图表"`,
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
				"/api/sessions/"+pathEscape(sessionID)+"/hub/skills:search",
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

func newSkillInstallCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "install <skill-id>",
		Short:   "把 Blade Hub Skill 安装到当前账号",
		Example: `blade hub skill install organization/data-analysis`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill, sessionID, err := skillAndSession(args[0])
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillInstallResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/hub/skills:install",
				skillUseRequest{Skill: skill},
				&resp,
				skillUseTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillInstall)
		},
	}
}

func newSkillUseCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "use <skill-id>",
		Short:   "把已安装的 Hub Skill 加载到当前会话",
		Example: `blade hub skill use organization/data-analysis`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill, sessionID, err := skillAndSession(args[0])
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillUseResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/hub/skills:use",
				skillUseRequest{Skill: skill},
				&resp,
				skillUseTimeout,
			); err != nil {
				return err
			}
			if resp.MCP != nil {
				if err := registerMCPRuntime(*resp.MCP); err != nil {
					return err
				}
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillUse)
		},
	}
}

func newSkillUpdateCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "update <skill-id>",
		Short:   "将当前会话中的指定 Skill 更新到 Blade Hub 最新版",
		Example: `blade hub skill update organization/data-analysis`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			skill, sessionID, err := skillAndSession(args[0])
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp skillUpdateResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/hub/skills:update",
				skillUseRequest{Skill: skill},
				&resp,
				skillUpdateTimeout,
			); err != nil {
				return err
			}
			if resp.MCP != nil {
				if err := registerMCPRuntime(*resp.MCP); err != nil {
					return err
				}
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSkillUpdate)
		},
	}
}

func newSkillPublishCmd() *cobra.Command {
	var org string
	c := &cobra.Command{
		Use:   "publish --org <organization>",
		Short: "发布当前会话 skill_data 到 Blade Hub",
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

func skillAndSession(raw string) (string, string, error) {
	skill := strings.TrimSpace(raw)
	if skill == "" {
		return "", "", client.NewInputError("skill 不能为空")
	}
	sessionID, err := currentSessionID()
	return skill, sessionID, err
}

func registerMCPRuntime(runtime skillMCPRuntime) error {
	if runtime.Alias == "" || (runtime.Command == "" && runtime.URL == "") {
		return client.NewInputError("Hub Skill 返回的 MCP 配置不完整")
	}
	args := []string{"bake", "create", runtime.Alias}
	if runtime.URL != "" {
		args = append(args, "--mcp", runtime.URL, "--transport", "streamable")
		keys := make([]string, 0, len(runtime.Headers))
		for key := range runtime.Headers {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			args = append(args, "--auth-header", key+":"+runtime.Headers[key])
		}
		args = append(args, "--force")
	} else {
		args = append(args, "--mcp-stdio", runtime.Command)
		args = append(args, "--force")
	}
	keys := make([]string, 0, len(runtime.Env))
	for key := range runtime.Env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		args = append(args, "--env", key+"="+runtime.Env[key])
	}
	output, err := runMCP2CLI(args...)
	if err != nil {
		return client.NewInputError(
			"注册 mcp2cli 命令失败：%v\n%s", err, strings.TrimSpace(string(output)),
		)
	}
	return nil
}

func renderSkillSearch(data any) string {
	resp, ok := data.(skillSearchResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Results) == 0 {
		return "Blade Hub 中未找到匹配 Skill\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Blade Hub 找到 %d 个 Skill：\n", len(resp.Results))
	for _, item := range resp.Results {
		writeSkillSummary(&b, item)
	}
	b.WriteString("\n已安装：blade hub skill use <skill_id>\n")
	b.WriteString("未安装：blade hub skill install <skill_id>，然后再 use\n")
	return b.String()
}

func renderSkillInstall(data any) string {
	resp, ok := data.(skillInstallResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if !resp.Installed {
		return "Skill 安装未完成\n"
	}
	next := resp.Next
	if next == "" {
		next = "blade hub skill use " + resp.SkillID
	}
	return fmt.Sprintf("已安装到 Blade Hub：%s\n下一步：%s\n", resp.SkillID, next)
}

func renderSkillUse(data any) string {
	resp, ok := data.(skillUseResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if candidates := renderSkillCandidates(resp.Candidates); candidates != "" {
		return candidates
	}
	var b strings.Builder
	fmt.Fprintf(&b, "已加载到当前会话：%s\n", resp.SkillID)
	if resp.Description != "" {
		fmt.Fprintf(&b, "描述：%s\n", resp.Description)
	}
	if resp.Path != "" {
		fmt.Fprintf(&b, "Skill 文档：%s\n", resp.Path)
	}
	if resp.MCP != nil {
		fmt.Fprintf(&b, "工具已注册：%s\n", resp.MCP.Invoke)
		fmt.Fprintf(&b, "先查看工具：%s --list\n", resp.MCP.Invoke)
	}
	b.WriteString("下一步：读取 Skill 文档，并按其中流程执行。\n")
	return b.String()
}

func renderSkillUpdate(data any) string {
	resp, ok := data.(skillUpdateResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if candidates := renderSkillCandidates(resp.Candidates); candidates != "" {
		return candidates
	}
	return fmt.Sprintf(
		"已更新：%s\n下一步：blade hub skill use %s\n",
		resp.SkillID,
		resp.SkillID,
	)
}

func renderSkillCandidates(candidates []skillSummary) string {
	if len(candidates) == 0 {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "匹配到 %d 个候选 Skill，请使用准确 ID：\n", len(candidates))
	for _, item := range candidates {
		writeSkillSummary(&b, item)
	}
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
	b.WriteString("\n发布时使用：blade hub skill publish --org <id>\n")
	return b.String()
}

func writeSkillSummary(b *strings.Builder, item skillSummary) {
	status := "未安装"
	if item.Installed {
		status = "已安装"
	}
	fmt.Fprintf(b, "- %s [%s]", item.SkillID, status)
	if item.DisplayName != "" && item.DisplayName != item.SkillID {
		fmt.Fprintf(b, "（%s）", item.DisplayName)
	}
	b.WriteString("\n")
	if item.Description != "" {
		fmt.Fprintf(b, "  %s\n", item.Description)
	}
}

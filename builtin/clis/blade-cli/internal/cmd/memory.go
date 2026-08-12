package cmd

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 后端返回的单条记忆。字段对齐 server/routes/memories.py 的 MemoryResponse。
type memory struct {
	ID           int    `json:"id"`
	Type         string `json:"type"`
	Content      string `json:"content"`
	SkillName    string `json:"skill_name,omitempty"`
	RecordType   string `json:"record_type,omitempty"`
	Scope        string `json:"scope,omitempty"`
	Owner        string `json:"owner,omitempty"`
	Topic        string `json:"topic,omitempty"`
	SupersededBy *int   `json:"superseded_by,omitempty"`
	WriteReason  string `json:"write_reason,omitempty"`
	CreatedAt    string `json:"created_at"`
	UpdatedAt    string `json:"updated_at,omitempty"`
	HitCount     int    `json:"hit_count"`
	LastHitAt    string `json:"last_hit_at,omitempty"`
	Disabled     bool   `json:"disabled"`
}

type memoryListResp struct {
	Items []memory `json:"items"`
	Total int      `json:"total"`
}

func newMemoryCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "memory",
		Short: "记忆管理：搜索、列举、读取、写入",
	}
	c.AddCommand(newMemorySearchCmd())
	c.AddCommand(newMemoryListCmd())
	c.AddCommand(newMemoryGetCmd())
	c.AddCommand(newMemoryWriteCmd())
	return c
}

// ---- search --------------------------------------------------------------

func newMemorySearchCmd() *cobra.Command {
	var (
		scope, owner, topic, skill string
		limit                      int
		includeDisabled            bool
	)
	c := &cobra.Command{
		Use:     "search <query>",
		Short:   "按关键词搜索记忆",
		Example: `blade memory search "Python 偏好" --scope user --limit 5`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			q := map[string]string{
				"keyword": args[0],
				"limit":   strconv.Itoa(limit),
			}
			addOptional(q, "scope", scope)
			addOptional(q, "owner", owner)
			addOptional(q, "topic", topic)
			addOptional(q, "skill_name", skill)
			// 默认只看启用中的：共享记忆（biz_role/skill_comment）对非写入者
			// 默认是停用状态（对方没手动订阅），混进搜索结果又不显眼地标出来，
			// 会被误当成正常生效的记忆采信。要看全部（含停用/未订阅）显式加
			// --include-disabled。
			if !includeDisabled {
				q["status"] = "active"
			}

			var resp memoryListResp
			if err := cli.Get("/api/memories", q, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderMemoryList)
		},
	}
	c.Flags().StringVar(&scope, "scope", "", "user | biz_role | skill_comment")
	c.Flags().StringVar(&owner, "owner", "", "记忆 owner（biz_role/skill_comment 用）")
	c.Flags().StringVar(&topic, "topic", "", "主题过滤")
	c.Flags().StringVar(&skill, "skill", "", "限定 skill_name")
	c.Flags().IntVar(&limit, "limit", 20, "返回条数上限")
	c.Flags().BoolVar(&includeDisabled, "include-disabled", false, "包含已停用/未订阅的共享记忆")
	return c
}

// ---- list ----------------------------------------------------------------

func newMemoryListCmd() *cobra.Command {
	var (
		scope, owner, topic, skill string
		limit, offset              int
	)
	c := &cobra.Command{
		Use:     "list",
		Short:   "按过滤条件枚举记忆",
		Example: `blade memory list --scope user --limit 20`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			q := map[string]string{
				"limit":  strconv.Itoa(limit),
				"offset": strconv.Itoa(offset),
			}
			addOptional(q, "scope", scope)
			addOptional(q, "owner", owner)
			addOptional(q, "topic", topic)
			addOptional(q, "skill_name", skill)

			var resp memoryListResp
			if err := cli.Get("/api/memories", q, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderMemoryList)
		},
	}
	c.Flags().StringVar(&scope, "scope", "", "user | biz_role | skill_comment")
	c.Flags().StringVar(&owner, "owner", "", "记忆 owner")
	c.Flags().StringVar(&topic, "topic", "", "主题过滤")
	c.Flags().StringVar(&skill, "skill", "", "限定 skill_name")
	c.Flags().IntVar(&limit, "limit", 20, "返回条数上限")
	c.Flags().IntVar(&offset, "offset", 0, "翻页起点")
	return c
}

// ---- get -----------------------------------------------------------------

func newMemoryGetCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "get <id>",
		Short:   "获取单条记忆",
		Example: `blade memory get 42`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var m memory
			if err := cli.Get("/api/memories/"+args[0], nil, &m); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), m, renderMemoryOne)
		},
	}
}

// ---- write ---------------------------------------------------------------

func newMemoryWriteCmd() *cobra.Command {
	var (
		content, mtype, scope, owner, topic, skill, reason string
	)
	c := &cobra.Command{
		Use:   "write",
		Short: "写入新记忆",
		Long: `写入新记忆。v1 不支持 update/replace；纠正旧记忆请在 Web 控制台禁用后重新 write。

  --type 必填，可选 feedback | experience
  --scope user：关于用户的偏好/事实，owner 默认当前用户
  --scope biz_role：关于业务角色的，owner 形如 solution:xxx/biz_role:yyy
  --scope skill_comment：对 skill 的使用心得，配合 --skill <name>`,
		Example: `# 用户偏好
blade memory write --scope user --type feedback \
  --content "用户偏好 Python 3.12 + UV 管理依赖" --topic coding-style

# 业务角色心得
blade memory write --scope biz_role --type experience \
  --owner "solution:contract_review/biz_role:legal_specialist" \
  --content "法务在审合同时会优先核对违约金条款"

# 技能使用心得
blade memory write --scope skill_comment --type experience \
  --skill helicone-debug --content "Free plan 不支持 batch query"`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(content) == "" {
				return fmt.Errorf("--content is required")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]any{
				"content": content,
				"type":    mtype,
			}
			addBodyOptional(body, "scope", scope)
			addBodyOptional(body, "owner", owner)
			addBodyOptional(body, "topic", topic)
			addBodyOptional(body, "skill_name", skill)
			addBodyOptional(body, "write_reason", reason)

			var m memory
			if err := cli.Post("/api/memories", body, &m); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), m, renderMemoryOne)
		},
	}
	c.Flags().StringVar(&content, "content", "", "记忆内容（必填）")
	c.Flags().StringVar(&mtype, "type", "feedback", "feedback | experience")
	c.Flags().StringVar(&scope, "scope", "", "user | biz_role | skill_comment")
	c.Flags().StringVar(&owner, "owner", "", "记忆 owner（biz_role/skill_comment 用）")
	c.Flags().StringVar(&topic, "topic", "", "主题")
	c.Flags().StringVar(&skill, "skill", "", "skill_name（skill_comment 必填）")
	c.Flags().StringVar(&reason, "reason", "", "写入原因（供后续审计/搜索）")
	return c
}

// ---- helpers -------------------------------------------------------------

func addOptional(q map[string]string, k, v string) {
	if strings.TrimSpace(v) != "" {
		q[k] = v
	}
}

func addBodyOptional(b map[string]any, k, v string) {
	if strings.TrimSpace(v) != "" {
		b[k] = v
	}
}

// renderMemoryList 默认文本：标题 + 每条一段。
func renderMemoryList(data any) string {
	resp, ok := data.(memoryListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "no memories found\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "found %d memories (total %d):\n", len(resp.Items), resp.Total)
	for _, m := range resp.Items {
		b.WriteString("\n")
		b.WriteString(memoryShortBlock(m))
	}
	return b.String()
}

func renderMemoryOne(data any) string {
	m, ok := data.(memory)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return memoryFullBlock(m)
}

func memoryShortBlock(m memory) string {
	var b strings.Builder
	fmt.Fprintf(&b, "#%d [%s/%s] %s\n", m.ID, m.Scope, m.Type, oneLine(m.Content, 80))
	meta := []string{}
	if m.Owner != "" {
		meta = append(meta, "owner="+m.Owner)
	}
	if m.Topic != "" {
		meta = append(meta, "topic="+m.Topic)
	}
	if m.SkillName != "" {
		meta = append(meta, "skill="+m.SkillName)
	}
	if m.HitCount > 0 {
		meta = append(meta, fmt.Sprintf("hits=%d", m.HitCount))
	}
	if len(meta) > 0 {
		fmt.Fprintf(&b, "   %s\n", strings.Join(meta, " "))
	}
	// list/search 默认不按状态过滤（审计用途），停用的记忆混在结果里如果不
	// 标出来，会被误当成正常生效的记忆采信——尤其是共享记忆默认对非写入者
	// 停用（opt-in），大多数搜到的"停用"其实是"我还没手动订阅"，不是失效。
	if m.Disabled {
		fmt.Fprintf(&b, "   ⚠ 已停用（写入者视角，或你尚未启用这条共享记忆——参考前需确认）\n")
	}
	return b.String()
}

func memoryFullBlock(m memory) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Memory #%d\n", m.ID)
	format.PrependLabel(&b, "Type", m.Type)
	format.PrependLabel(&b, "Scope", m.Scope)
	format.PrependLabel(&b, "Owner", m.Owner)
	format.PrependLabel(&b, "Topic", m.Topic)
	format.PrependLabel(&b, "Skill", m.SkillName)
	format.PrependLabel(&b, "Hits", strconv.Itoa(m.HitCount))
	format.PrependLabel(&b, "Created", m.CreatedAt)
	format.PrependLabel(&b, "Updated", m.UpdatedAt)
	if m.Disabled {
		format.PrependLabel(&b, "Status", "disabled")
	}
	b.WriteString("--\n")
	b.WriteString(m.Content)
	b.WriteString("\n")
	return b.String()
}

func oneLine(s string, max int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > max {
		return s[:max] + "..."
	}
	return s
}

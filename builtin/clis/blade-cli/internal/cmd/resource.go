package cmd

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type resourceID string

func (r *resourceID) UnmarshalJSON(data []byte) error {
	s := strings.TrimSpace(string(data))
	if s == "null" {
		*r = ""
		return nil
	}
	s = strings.Trim(s, `"`)
	*r = resourceID(s)
	return nil
}

func (r resourceID) String() string { return string(r) }
func (r resourceID) MarshalJSON() ([]byte, error) {
	return json.Marshal(string(r))
}

type resourceItem struct {
	ID          resourceID     `json:"id"`
	Type        string         `json:"type"`
	Subtype     string         `json:"subtype"`
	Driver      string         `json:"driver,omitempty"`
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Tags        []string       `json:"tags,omitempty"`
	Config      map[string]any `json:"config"`
	CreatedAt   string         `json:"created_at"`
	UpdatedAt   string         `json:"updated_at,omitempty"`
	IsOwner     *bool          `json:"is_owner,omitempty"`
}

type resourceListResp struct {
	Items []resourceItem `json:"items"`
	Total int            `json:"total"`
}

var secretKeyRegex = regexp.MustCompile(
	`(?i)(password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth[-_]?token|auth[-_]?secret|authorization|cookie|bearer|x-auth|dsn|connection[-_]?string)`,
)

func isSecretKey(k string) bool { return secretKeyRegex.MatchString(k) }

func newResourceCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "resource",
		Short: "用户资源：列举、获取及调用 A2A 智能体",
		Long: `查询用户在 skill_registry 上配置好的资源（数据源、工具、agent 等）。

典型用法：
  blade resource list --owner me                  # 自己的所有资源
  blade resource list --type datasource           # 只看数据源
  blade resource get 12                           # 取详情，secrets 默认遮显
  blade resource get 12 --reveal                  # 显示 secret 明文
  blade resource get 12 --json --jq '.config'     # 进 agent context 只塞 config
  blade resource invoke 12 --message '请检查这段通知' # 调用已保存的 A2A 智能体`,
	}
	c.AddCommand(newResourceListCmd())
	c.AddCommand(newResourceGetCmd())
	c.AddCommand(newResourceInvokeCmd())
	return c
}

type resourceInvokeResult struct {
	OK      bool   `json:"ok"`
	Level   string `json:"level"`
	Message string `json:"message"`
	Reply   string `json:"reply"`
}

func newResourceInvokeCmd() *cobra.Command {
	var message string
	c := &cobra.Command{
		Use:   "invoke <id>",
		Short: "向已保存的 A2A 智能体发送消息",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := strconv.ParseInt(args[0], 10, 64)
			if err != nil || id <= 0 {
				return fmt.Errorf("resource id must be a positive integer")
			}
			message := strings.TrimSpace(message)
			if message == "" {
				return fmt.Errorf("--message cannot be empty")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var result resourceInvokeResult
			path := fmt.Sprintf("/api/registry/resources/%d/a2a/message", id)
			if err := cli.Post(path, map[string]string{"message": message}, &result); err != nil {
				return err
			}
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), result, func(_ any) string {
				if result.Reply == "" {
					return result.Message + "\n"
				}
				return result.Message + "\n\n" + result.Reply + "\n"
			})
		},
	}
	c.Flags().StringVar(&message, "message", "", "发送给智能体的文本任务")
	return c
}

func newResourceListCmd() *cobra.Command {
	var (
		typ, subtype, owner string
		limit, offset       int
		reveal              bool
	)
	c := &cobra.Command{
		Use:   "list",
		Short: "列举资源",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			q := map[string]string{
				"limit":  strconv.Itoa(limit),
				"offset": strconv.Itoa(offset),
			}
			addOptional(q, "type", typ)
			addOptional(q, "subtype", subtype)
			addOptional(q, "owner", owner)
			if reveal {
				q["reveal"] = "true"
			}

			var resp resourceListResp
			if err := cli.Get("/api/registry/resources", q, &resp); err != nil {
				return err
			}
			opts := currentFormatOptions()
			if !reveal {
				if opts.JSON || opts.JQ != "" {
					for i := range resp.Items {
						stripSecrets(resp.Items[i].Config)
					}
				} else {
					for i := range resp.Items {
						maskSecretsForDisplay(resp.Items[i].Config)
					}
				}
			}
			return format.Render(os.Stdout, opts, resp, renderResourceList)
		},
	}
	c.Flags().StringVar(&typ, "type", "", "type 过滤：datasource / tool / agent")
	c.Flags().StringVar(&subtype, "subtype", "", "subtype 过滤")
	c.Flags().StringVar(&owner, "owner", "", `owner 过滤；目前只接受 "me"`)
	c.Flags().IntVar(&limit, "limit", 50, "返回条数上限")
	c.Flags().IntVar(&offset, "offset", 0, "翻页起点")
	c.Flags().BoolVar(&reveal, "reveal", false, "返回 secret 明文（默认 mask，--json / --jq 输出也不含 secret）")
	return c
}

func newResourceGetCmd() *cobra.Command {
	var reveal bool
	c := &cobra.Command{
		Use:   "get <id>",
		Short: "获取资源详情",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(args[0]) == "" {
				return fmt.Errorf("resource id is required")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			q := map[string]string{}
			if reveal {
				q["reveal"] = "true"
			}
			var item resourceItem
			if err := cli.Get("/api/registry/resources/"+url.PathEscape(args[0]), q, &item); err != nil {
				return err
			}
			opts := currentFormatOptions()
			if !reveal {
				if opts.JSON || opts.JQ != "" {
					stripSecrets(item.Config)
				} else {
					maskSecretsForDisplay(item.Config)
				}
			}
			return format.Render(os.Stdout, opts, item, func(d any) string {
				return renderResourceOne(d, reveal)
			})
		},
	}
	c.Flags().BoolVar(&reveal, "reveal", false, "返回 secret 明文（默认 mask，--json / --jq 输出也不含 secret）")
	return c
}

func stripSecrets(cfg map[string]any) {
	if cfg == nil {
		return
	}
	for k, v := range cfg {
		if isSecretKey(k) {
			delete(cfg, k)
			continue
		}
		stripSecretsInValue(v)
	}
}

func stripSecretsInValue(v any) {
	switch t := v.(type) {
	case map[string]any:
		stripSecrets(t)
	case []any:
		for _, item := range t {
			stripSecretsInValue(item)
		}
	}
}

func maskSecretsForDisplay(cfg map[string]any) {
	if cfg == nil {
		return
	}
	for k, v := range cfg {
		if isSecretKey(k) {
			cfg[k] = "***"
			continue
		}
		maskSecretsInValue(v)
	}
}

func maskSecretsInValue(v any) {
	switch t := v.(type) {
	case map[string]any:
		maskSecretsForDisplay(t)
	case []any:
		for _, item := range t {
			maskSecretsInValue(item)
		}
	}
}

func renderResourceList(data any) string {
	resp, ok := data.(resourceListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "no resources found\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "found %d resources (total %d):\n", len(resp.Items), resp.Total)
	for _, r := range resp.Items {
		b.WriteString("\n")
		b.WriteString(resourceShortBlock(r))
	}
	return b.String()
}

func renderResourceOne(data any, reveal bool) string {
	item, ok := data.(resourceItem)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return resourceFullBlock(item, reveal)
}

func resourceShortBlock(r resourceItem) string {
	var b strings.Builder
	typeStr := r.Type
	if r.Subtype != "" {
		typeStr += "/" + r.Subtype
	}
	if r.Driver != "" {
		typeStr += "/" + r.Driver
	}
	fmt.Fprintf(&b, "#%s [%s] %s\n", r.ID, typeStr, r.Name)
	if r.Description != "" {
		fmt.Fprintf(&b, "   %s\n", oneLine(r.Description, 80))
	}
	if len(r.Tags) > 0 {
		fmt.Fprintf(&b, "   tags=%s\n", strings.Join(r.Tags, ","))
	}
	return b.String()
}

func resourceFullBlock(r resourceItem, reveal bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Resource #%s\n", r.ID)
	format.PrependLabel(&b, "Type", r.Type)
	format.PrependLabel(&b, "Subtype", r.Subtype)
	format.PrependLabel(&b, "Driver", r.Driver)
	format.PrependLabel(&b, "Name", r.Name)
	format.PrependLabel(&b, "Description", r.Description)
	if len(r.Tags) > 0 {
		format.PrependLabel(&b, "Tags", strings.Join(r.Tags, ", "))
	}
	format.PrependLabel(&b, "Created", r.CreatedAt)
	format.PrependLabel(&b, "Updated", r.UpdatedAt)
	if r.IsOwner != nil {
		format.PrependLabel(&b, "Owner", boolStr(*r.IsOwner, "me", "other"))
	}
	b.WriteString("--\n")
	b.WriteString("config:\n")
	keys := make([]string, 0, len(r.Config))
	for k := range r.Config {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := r.Config[k]
		if !reveal && isSecretKey(k) {
			fmt.Fprintf(&b, "  %s = ***\n", k)
			continue
		}
		fmt.Fprintf(&b, "  %s = %s\n", k, formatConfigValue(v))
	}
	if !reveal {
		for _, k := range keys {
			if isSecretKey(k) {
				b.WriteString("\n(use --reveal to show secret values)\n")
				break
			}
		}
	}
	return b.String()
}

func formatConfigValue(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case nil:
		return ""
	default:
		raw, err := json.Marshal(x)
		if err != nil {
			return fmt.Sprintf("%v", x)
		}
		return string(raw)
	}
}

func boolStr(b bool, t, f string) string {
	if b {
		return t
	}
	return f
}

func oneLine(s string, max int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > max {
		return s[:max] + "..."
	}
	return s
}

func addOptional(q map[string]string, k, v string) {
	if strings.TrimSpace(v) != "" {
		q[k] = v
	}
}

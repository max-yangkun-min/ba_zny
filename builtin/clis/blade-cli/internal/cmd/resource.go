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

// resourceID 同时接受 JSON number 和 string——bh 当前实现是 int 自增，
// 但 web 端 client 已经把 ID 建模为 number|string，未来后端可能切到字符串
// (UUID / slug)。用 resourceID 这种 polymorphic 类型可以同时兼容。
type resourceID string

func (r *resourceID) UnmarshalJSON(data []byte) error {
	s := strings.TrimSpace(string(data))
	if s == "null" {
		*r = ""
		return nil
	}
	// 去掉 string 的外层引号；number 直接用原值。
	s = strings.Trim(s, `"`)
	*r = resourceID(s)
	return nil
}

func (r resourceID) String() string { return string(r) }
func (r resourceID) MarshalJSON() ([]byte, error) {
	// 序列化回 JSON 用 string，保留 raw 形态——agent 拿到的 JSON 输出
	// 不再依赖原始数值类型，跨版本一致。
	return json.Marshal(string(r))
}

// resource 字段跟 bh 的 ResourceResponse 对齐。config 是任意 map（含可能的
// secret 字段，由 reveal 控制是否打印明文）。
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

// 字段名启发式判断 secret——和 bh secret_keys.py 的模式保持一致，
// 让前端/CLI 在拿到 owner 视角的明文 config 时能本地遮显示。额外加上
// authorization / cookie / bearer / x-auth 等 HTTP header 常见敏感字段，
// 因为 tool/http 的 config.headers 里会嵌套这类 key。
var secretKeyRegex = regexp.MustCompile(
	`(?i)(password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|auth[-_]?token|auth[-_]?secret|authorization|cookie|bearer|x-auth|dsn|connection[-_]?string)`,
)

func isSecretKey(k string) bool { return secretKeyRegex.MatchString(k) }

func newResourceCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "resource",
		Short: "用户资源：列举、获取（datasource / tool / agent）",
		Long: `查询用户在 skill_registry 上配置好的资源（数据源、工具、agent 等）。

典型用法：
  blade resource list --owner me                  # 自己的所有资源
  blade resource list --type datasource           # 只看数据源
  blade resource get 12                           # 取详情，secrets 默认遮显
  blade resource get 12 --reveal                  # 显示 secret 明文
  blade resource get 12 --json --jq '.config'     # 进 agent context 只塞 config`,
	}
	c.AddCommand(newResourceListCmd())
	c.AddCommand(newResourceGetCmd())
	return c
}

// ---- list -----------------------------------------------------------------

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
			// reveal=false 时按渲染路径分情况处理 secret：
			//   - JSON / JQ：strip（递归删 key + 删占位），不进 agent context
			//   - default text：mask（递归把 value 改成 "***"），保留 key
			//     给人类视角看到"有 secret"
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

// ---- get ------------------------------------------------------------------

func newResourceGetCmd() *cobra.Command {
	var reveal bool
	c := &cobra.Command{
		Use:   "get <id>",
		Short: "获取资源详情",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			// 不做 int 校验——bh 当前实现是 int 自增，但未来可能切到字符串
			// (UUID / slug)。CLI 把 id 原样传给 server route，能不能解析由
			// server 决定（404 / 400 自然透出来）。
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
			// 用 PathEscape 处理 id：现在虽然 bh 还是 int，但 resourceID
			// 类型支持 string，含 `?` `/` `#` 之类的字符直接拼会破坏 URL
			// 结构（`a?b` 当 query，`org/foo` 当多段路径）。
			if err := cli.Get("/api/registry/resources/"+url.PathEscape(args[0]), q, &item); err != nil {
				return err
			}
			// reveal=false 时按渲染路径分情况处理 secret：
			//   - JSON / JQ：strip（递归删 key + 删占位），不进 agent context
			//   - default text：mask（递归 value → "***"）保留 key，让
			//     resourceFullBlock 显示 "password = ***" + hint，nested
			//     如 headers.Authorization 也能遮显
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

// stripSecrets 递归剥 config 里按字段名匹配的 secret——给 reveal=false
// 时 JSON/JQ 路径的本地兜底，跟 secretKeyRegex 同款判断。包括嵌套 map
// （如 tool/http 的 config.headers.Authorization）和 slice 元素。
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

// maskSecretsForDisplay 跟 stripSecrets 同款递归遍历，但把匹配 secretKeyRegex
// 的字段 value 替换成 "***" 而不是删除——给默认 text 渲染路径用。这样
// nested config（如 headers.Authorization）也能在人类视角的 overview 里
// 被遮显，不会通过 json.Marshal 整段 nested map 时把 token 直接打到屏幕。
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

// ---- rendering ------------------------------------------------------------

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
	// 排序输出，避免 map 迭代顺序变动导致差异。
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
		// 给人类一个提示——但只在确实有 secret 字段被遮时才打。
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

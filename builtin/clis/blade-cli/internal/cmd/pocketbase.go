package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/so2liu/blade-agent/cli/internal/pbclient"
	"github.com/spf13/cobra"
)

func newPbCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "pocketbase",
		Aliases: []string{"pb", "db"},
		Short:   "PocketBase：按项目起停后端实例、拿地址/令牌、跨项目总览与发布审计",
	}
	c.AddCommand(newPbStartCmd())
	c.AddCommand(newPbStopCmd())
	c.AddCommand(newPbStatusCmd())
	c.AddCommand(newPbListCmd())
	c.AddCommand(newPbURLCmd())
	c.AddCommand(newPbTokenCmd())
	c.AddCommand(newPbAuditCmd())
	return c
}

func newPbAuditCmd() *cobra.Command {
	var pbURL string
	var pbIdentity string
	var pbPassword string
	var publicCols []string
	c := &cobra.Command{
		Use:   "audit [schema.json]",
		Short: "发布前确定性安全审计：明确公开、canonical 宽权限等高危配置阻止发布",
		Long: `对业务数据表和账号表做确定性安全审计。

不指定文件时，从 POCKETBASE_URL 的运行实例读取当前 collection；
指定 schema.json 时，审计该文件（可为 collection 数组或 {"items": [...]}）。

发现高危配置（block）时以非零退出码阻止发布；确需公开提交表单，
必须先配置限流，再用 --public <表名> 显式确认“该表允许匿名 create 且限流已生效”；
该声明仍不放行公开读取。

此命令不会解释任意自定义权限表达式。owner、组织、角色和管理员权限须由 Agent
根据 PocketBase Skill 生成应用权限矩阵，并用真实请求验证。`,
		Example: `blade db audit schema.json --public feedback`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cols, err := loadCollections(args, pbURL, pbIdentity, pbPassword)
			if err != nil {
				return err
			}
			report := auditCollections(cols, publicCols)
			if renderErr := format.Render(os.Stdout, currentFormatOptions(), report, renderPbAudit); renderErr != nil {
				return renderErr
			}
			if report.Blocked {
				return client.NewInputError("审计发现 %d 项高危配置，已阻止发布", report.blockCount())
			}
			return nil
		},
	}
	c.Flags().StringVar(&pbURL, "pb-url", "", "PocketBase 地址（覆盖 POCKETBASE_URL）")
	c.Flags().StringVar(&pbIdentity, "pb-identity", "", "超管邮箱（live 模式读取 collection 用，默认取 POCKETBASE_SUPERUSER_EMAIL）")
	c.Flags().StringVar(&pbPassword, "pb-password", "", "超管密码（默认取 POCKETBASE_SUPERUSER_PASSWORD）")
	c.Flags().StringSliceVar(
		&publicCols,
		"public",
		nil,
		"确认公开提交表单已配置限流（仅放行该表匿名 create，仍禁止公开读取）",
	)
	return c
}

func loadCollections(args []string, pbURL, identity, password string) ([]pbclient.Collection, error) {
	if len(args) == 1 && strings.TrimSpace(args[0]) != "" {
		data, err := os.ReadFile(args[0])
		if err != nil {
			return nil, client.NewInputError("读取 schema 文件失败：%v", err)
		}
		cols, err := parseCollections(data)
		if err != nil {
			return nil, client.NewInputError("解析 schema 失败：%v", err)
		}
		return cols, nil
	}
	pbURL = strings.TrimSpace(pbURL)
	if pbURL == "" {
		pbURL = strings.TrimSpace(os.Getenv(pbclient.EnvURL))
	}
	if proj, perr := os.Getwd(); perr == nil {
		if inst, running := instanceRunning(proj); running {
			localURL := pbBaseURL(inst.Port)
			if pbURL == "" {
				pbURL = localURL
			}
			if strings.TrimRight(pbURL, "/") == localURL && (identity == "" || password == "") {
				if su, serr := readPBSuperuser(proj); serr == nil {
					if identity == "" {
						identity = su.Identity
					}
					if password == "" {
						password = su.Password
					}
				}
			}
		}
	}
	pb, err := pbclient.New(pbURL)
	if err != nil {
		return nil, client.NewConfigError("%v", err)
	}
	if identity == "" {
		identity = os.Getenv("POCKETBASE_SUPERUSER_EMAIL")
	}
	if password == "" {
		password = os.Getenv("POCKETBASE_SUPERUSER_PASSWORD")
	}
	if identity == "" || password == "" {
		return nil, client.NewConfigError(
			"live 模式读取 collection 需要超管凭据：先 `blade pocketbase start`（自动就绪），或用 " +
				"--pb-identity/--pb-password / POCKETBASE_SUPERUSER_EMAIL/PASSWORD，或审计导出的 schema 文件")
	}
	if err := pb.AuthSuperuser(identity, password); err != nil {
		return nil, client.NewAuthError("PocketBase 超管鉴权失败：%v", err)
	}
	cols, err := pb.ListCollections()
	if err != nil {
		return nil, client.NewServerError("%v", err)
	}
	if err := validateCollections(cols); err != nil {
		return nil, client.NewServerError("PocketBase 返回无效 collection：%v", err)
	}
	return cols, nil
}

func parseCollections(data []byte) ([]pbclient.Collection, error) {
	trimmed := strings.TrimSpace(string(data))
	if strings.HasPrefix(trimmed, "[") {
		return decodeSchemaCollections(data)
	}
	var wrapped map[string]json.RawMessage
	if err := json.Unmarshal(data, &wrapped); err != nil {
		return nil, err
	}
	for _, key := range []string{"items", "collections"} {
		raw, ok := wrapped[key]
		if !ok {
			continue
		}
		if string(raw) == "null" {
			return nil, fmt.Errorf("%s 必须是 collection 数组，不能为 null", key)
		}
		cols, err := decodeSchemaCollections(raw)
		if err != nil {
			return nil, fmt.Errorf("%s 必须是有效 collection 数组：%w", key, err)
		}
		return cols, nil
	}
	return nil, fmt.Errorf(`schema 顶层对象必须包含 "items" 或 "collections" 数组`)
}

func decodeSchemaCollections(data []byte) ([]pbclient.Collection, error) {
	var entries []json.RawMessage
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, err
	}
	cols := make([]pbclient.Collection, 0, len(entries))
	rawFields := make([]map[string]json.RawMessage, 0, len(entries))
	for i, entry := range entries {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(entry, &fields); err != nil {
			return nil, fmt.Errorf("collection[%d] 必须是对象：%w", i, err)
		}
		var col pbclient.Collection
		if err := json.Unmarshal(entry, &col); err != nil {
			return nil, fmt.Errorf("collection[%d] 解析失败：%w", i, err)
		}
		cols = append(cols, col)
		rawFields = append(rawFields, fields)
	}
	if err := validateCollections(cols); err != nil {
		return nil, err
	}
	for i, col := range cols {
		if col.System {
			return nil, fmt.Errorf(
				"collection[%d] %q 不能在 schema 文件中声明为 system；系统表只可信任运行中 PocketBase 返回的标记",
				i,
				col.Name,
			)
		}
		fieldsRaw, ok := rawFields[i]["fields"]
		if !ok || strings.TrimSpace(string(fieldsRaw)) == "null" {
			return nil, fmt.Errorf(
				"collection[%d] %q 缺少 fields 数组，无法确认文件与敏感字段",
				i,
				col.Name,
			)
		}
		var fieldEntries []json.RawMessage
		if err := json.Unmarshal(fieldsRaw, &fieldEntries); err != nil {
			return nil, fmt.Errorf(
				"collection[%d] %q 的 fields 必须是数组：%w",
				i,
				col.Name,
				err,
			)
		}
		for fieldIndex, field := range col.Fields {
			if strings.TrimSpace(field.Name) == "" || strings.TrimSpace(field.Type) == "" {
				return nil, fmt.Errorf(
					"collection[%d] %q 的 fields[%d] 必须包含 name 和 type",
					i,
					col.Name,
					fieldIndex,
				)
			}
		}
		required := []string{"listRule", "viewRule"}
		if col.Type != "view" {
			required = append(required, "createRule", "updateRule", "deleteRule")
		}
		if col.Type == "auth" {
			required = append(required, "manageRule")
		}
		for _, field := range required {
			if _, ok := rawFields[i][field]; !ok {
				return nil, fmt.Errorf(
					"collection[%d] %q 缺少 %s（显式 null 才表示锁定）",
					i,
					col.Name,
					field,
				)
			}
		}
	}
	return cols, nil
}

func validateCollections(cols []pbclient.Collection) error {
	for i, col := range cols {
		if strings.TrimSpace(col.Name) == "" {
			return fmt.Errorf("collection[%d] 缺少 name", i)
		}
		switch col.Type {
		case "base", "auth", "view":
		default:
			return fmt.Errorf(
				"collection[%d] %q 的 type 必须是 base、auth 或 view，实际为 %q",
				i,
				col.Name,
				col.Type,
			)
		}
	}
	return nil
}


type auditFinding struct {
	Severity   string `json:"severity"` // block | warn
	Collection string `json:"collection"`
	Rule       string `json:"rule,omitempty"`
	Message    string `json:"message"`
}

type auditReport struct {
	OK       bool           `json:"ok"`
	Blocked  bool           `json:"blocked"`
	Findings []auditFinding `json:"findings"`
}

func (r auditReport) blockCount() int {
	n := 0
	for _, f := range r.Findings {
		if f.Severity == "block" {
			n++
		}
	}
	return n
}

func ruleIsOpen(r pbclient.Rule) bool {
	return r != nil && strings.TrimSpace(*r) == ""
}

func ruleIsAnyAuth(r pbclient.Rule) bool {
	if r == nil {
		return false
	}
	norm := normalizeRule(*r)
	return norm == `@request.auth.id!=""` || norm == `@request.auth.id!=''`
}

func normalizeRule(rule string) string {
	return strings.Join(strings.Fields(rule), "")
}

func auditCollections(cols []pbclient.Collection, publicCols []string) auditReport {
	public := map[string]bool{}
	for _, name := range publicCols {
		public[strings.TrimSpace(name)] = true
	}
	var findings []auditFinding
	add := func(sev, col, rule, msg string) {
		findings = append(findings, auditFinding{Severity: sev, Collection: col, Rule: rule, Message: msg})
	}

	for _, c := range cols {
		if c.System {
			continue
		}
		isView := c.Type == "view"
		isAuth := c.Type == "auth"

		for _, rr := range []struct {
			name string
			rule pbclient.Rule
		}{{"list", c.ListRule}, {"view", c.ViewRule}} {
			switch {
			case ruleIsOpen(rr.rule):
				add("block", c.Name, rr.name, "公开可读：规则为空串，PocketBase 允许匿名读取")
			case ruleIsAnyAuth(rr.rule):
				add("block", c.Name, rr.name, "任何登录用户可读全部记录，缺少 owner/角色范围约束")
			}
		}

		for _, f := range c.Fields {
			if f.Type != "file" || f.Protected {
				continue
			}
			add("block", c.Name, f.Name, "文件字段未开 protected：文件可绕过记录权限直接下载")
		}

		if isView {
			continue
		}

		for _, rr := range []struct {
			name string
			rule pbclient.Rule
		}{{"create", c.CreateRule}, {"update", c.UpdateRule}, {"delete", c.DeleteRule}} {
			if (rr.name == "update" || rr.name == "delete") && ruleIsAnyAuth(rr.rule) {
				add(
					"block",
					c.Name,
					rr.name,
					"任何登录用户均可修改或删除全部匹配记录，缺少 owner/角色范围约束",
				)
				continue
			}
			if !ruleIsOpen(rr.rule) {
				continue
			}
			if rr.name == "create" && isAuth {
				continue
			}
			if rr.name == "create" && public[c.Name] {
				add("warn", c.Name, "create", "公开提交表单：已通过 --public 确认限流生效，放行匿名 create")
				continue
			}
			add("block", c.Name, rr.name, "公开可写：规则为空串，PocketBase 允许匿名写入")
		}

		if isAuth {
			if ruleIsOpen(c.CreateRule) {
				add("block", c.Name, "create", "公开注册：账号表 createRule 为空串（--public 不豁免账号注册）")
			}
			if ruleIsOpen(c.ManageRule) || ruleIsAnyAuth(c.ManageRule) {
				add("block", c.Name, "manage", "manageRule 过宽：任何人/任何登录用户可特权管理账号（改密、改 verified 等）")
			}
		}
	}

	sort.SliceStable(findings, func(i, j int) bool {
		return findings[i].Severity == "block" && findings[j].Severity != "block"
	})
	blocked := false
	for _, f := range findings {
		if f.Severity == "block" {
			blocked = true
			break
		}
	}
	return auditReport{OK: !blocked, Blocked: blocked, Findings: findings}
}

func renderPbAudit(data any) string {
	r, ok := data.(auditReport)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	const scopeNote = "  下一步：静态门禁不解释自定义权限表达式；发布前须按 PocketBase Skill 运行应用权限矩阵。\n"
	if len(r.Findings) == 0 {
		return "安全审计：通过，未发现确定性高危配置\n" + scopeNote
	}
	var b strings.Builder
	if r.Blocked {
		fmt.Fprintf(&b, "安全审计：不通过（%d 项高危，阻止发布）\n", r.blockCount())
	} else {
		b.WriteString("安全审计：通过（仅提醒项）\n")
	}
	for _, f := range r.Findings {
		mark := "提醒"
		if f.Severity == "block" {
			mark = "高危"
		}
		rule := ""
		if f.Rule != "" {
			rule = " [" + f.Rule + "]"
		}
		fmt.Fprintf(&b, "  - %s %s%s：%s\n", mark, f.Collection, rule, f.Message)
	}
	b.WriteString(scopeNote)
	return b.String()
}

package sessionmcp

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const ConnectorRulesSchema = `CREATE TABLE connector_rule_setting(org_id TEXT NOT NULL,owner_id TEXT NOT NULL,connector_id TEXT NOT NULL,group_id TEXT NOT NULL,value TEXT NOT NULL CHECK(value IN ('allow','ask','off')),PRIMARY KEY(org_id,owner_id,connector_id,group_id))`

// RuleSetting is the small public Context summary of the current admission.
// It carries no credentials, remote catalog or tool argument schemas.
type RuleSetting struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Value string `json:"value"`
}

type ConnectorRule struct {
	ToolLabels   map[string]string `json:"-"`
	ID           string            `json:"id"`
	Label        string            `json:"label"`
	Description  string            `json:"description"`
	Default      string            `json:"default"`
	Tools        []string          `json:"tools"`
	Category     string            `json:"category,omitempty"`
	CategoryName string            `json:"category_name,omitempty"`
}
type ConnectorRuleView struct {
	Authorization string `json:"authorization,omitempty"`
	ConnectorRule
	Current     string     `json:"current"`
	ToolDetails []RuleTool `json:"tool_details"`
}
type RuleTool struct {
	Name  string `json:"name"`
	Label string `json:"label"`
}
type ConnectorRulesView struct {
	Groups []ConnectorRuleView `json:"groups"`
}

func validRuleValue(v string) bool { return v == "allow" || v == "off" }

func (c *ConnectorDefinition) validateRules() error {
	ops := map[string]int{}
	for _, op := range c.Operations {
		ops[op.Tool]++
		if c.Rules != nil && ops[op.Tool] > 1 {
			return errors.New("声明使用规则时，全部 operations 的工具名称必须唯一")
		}
	}
	ids := map[string]bool{}
	used := map[string]bool{}
	for _, g := range c.Rules {
		if g.ID == "" || g.ID == "unassigned" || ids[g.ID] || strings.TrimSpace(g.Label) == "" || !validRuleValue(normalizeRuleValue(g.Default)) || len(g.Tools) == 0 {
			return errors.New("连接器规则组需要唯一 id、名称、默认值和工具")
		}
		ids[g.ID] = true
		for _, tool := range g.Tools {
			if ops[tool] != 1 || used[tool] {
				return errors.New("规则工具必须唯一属于 operations，且不能重复归组")
			}
			used[tool] = true
		}
	}
	return nil
}
func (c *ConnectorDefinition) ruleGroups() []ConnectorRule {
	groups := slices.Clone(c.Rules)
	if c.Rules == nil {
		return groups
	}
	used := map[string]bool{}
	for _, g := range groups {
		for _, tool := range g.Tools {
			used[tool] = true
		}
	}
	remaining := []string{}
	for _, op := range c.Operations {
		if !used[op.Tool] {
			remaining = append(remaining, op.Tool)
		}
	}
	if len(remaining) > 0 {
		groups = append(groups, ConnectorRule{ID: "unassigned", Label: "其他操作", Description: "尚未单独分组的操作", Default: "allow", Tools: remaining})
	}
	return groups
}
func (s *Store) connectorRuleGroups(ctx context.Context, id Identity, org, name string, pkg *Package) ([]ConnectorRule, error) {
	if managed, ok := s.ManagedConnectors[name]; ok && managed.Rules != nil && pkg.Connector.Rules == nil {
		groups, err := managed.Rules(ctx, org, id.UserID)
		return effectiveRuleGroups(groups), err
	}
	return effectiveRuleGroups(pkg.Connector.ruleGroups()), nil
}
func (s *Store) ruleOverrides(ctx context.Context, id Identity, org, name string) (map[string]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT group_id,value FROM connector_rule_setting WHERE org_id=`+s.bind(1)+` AND owner_id=`+s.bind(2)+` AND connector_id=`+s.bind(3), org, id.UserID, name)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return nil, err
		}
		result[key] = normalizeRuleValue(value)
	}
	return result, rows.Err()
}
func (s *Store) ConnectorRules(ctx context.Context, id Identity, name string, patch map[string]string) (ConnectorRulesView, error) {
	result := ConnectorRulesView{Groups: []ConnectorRuleView{}}
	if !ValidConnectorName(name) {
		return result, domainError("连接器名称无效")
	}
	org, _, err := s.owner(ctx, id)
	if err != nil {
		return result, err
	}
	_, _, pkg, err := s.PackageFor(ctx, id.UserID, org, name)
	if err != nil {
		return result, err
	}
	if pkg.Connector == nil {
		return result, domainError("连接器声明不可用")
	}
	groups, err := s.connectorRuleGroups(ctx, id, org, name, pkg)
	if err != nil {
		return result, err
	}
	defaults := map[string]string{}
	for _, g := range groups {
		defaults[g.ID] = g.Default
	}
	if patch != nil {
		for key, value := range patch {
			if _, ok := defaults[key]; !ok || !validRuleValue(value) {
				return result, domainError("使用规则包含未知分组或无效设置")
			}
		}
		tx, err := s.DB.BeginTx(ctx, nil)
		if err != nil {
			return result, err
		}
		defer tx.Rollback()
		keys := make([]string, 0, len(patch))
		for key := range patch {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			value := patch[key]
			if value == defaults[key] {
				_, err = tx.ExecContext(ctx, `DELETE FROM connector_rule_setting WHERE org_id=$1 AND owner_id=$2 AND connector_id=$3 AND group_id=$4`, org, id.UserID, name, key)
			} else {
				_, err = tx.ExecContext(ctx, `INSERT INTO connector_rule_setting(org_id,owner_id,connector_id,group_id,value) VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id,owner_id,connector_id,group_id) DO UPDATE SET value=excluded.value`, org, id.UserID, name, key, value)
			}
			if err != nil {
				return result, err
			}
		}
		if err = tx.Commit(); err != nil {
			return result, err
		}
	}
	overrides := map[string]string{}
	if len(groups) > 0 {
		overrides, err = s.ruleOverrides(ctx, id, org, name)
		if err != nil {
			return result, err
		}
	}
	for _, g := range groups {
		current := g.Default
		if value, ok := overrides[g.ID]; ok {
			current = value
		}
		view := ConnectorRuleView{ConnectorRule: g, Current: current, ToolDetails: []RuleTool{}}
		for _, tool := range g.Tools {
			label := g.ToolLabels[tool]
			if label == "" {
				label = connectorOperationLabels[tool]
			}
			if label == "" {
				label = tool
			}
			view.ToolDetails = append(view.ToolDetails, RuleTool{Name: tool, Label: label})
		}
		result.Groups = append(result.Groups, view)
	}
	return result, nil
}

// applyConnectorRules is called only after managed operation expansion. List and
// dispatch both consume this final admission, including a non-nil empty allowlist.
func (s *Store) applyConnectorRules(ctx context.Context, id Identity, org string, a *Admission, pkg *Package, purpose Purpose) error {
	if purpose == ConnectionPurpose || pkg.Connector == nil {
		return nil
	}
	groups, err := s.connectorRuleGroups(ctx, id, org, a.Plugin, pkg)
	if err != nil {
		return err
	}
	managed, registered := s.ManagedConnectors[a.Plugin]
	if pkg.Connector.Rules == nil && (!registered || managed.Rules == nil) {
		return nil
	}
	overrides := map[string]string{}
	if len(groups) > 0 {
		overrides, err = s.ruleOverrides(ctx, id, org, a.Plugin)
		if err != nil {
			return err
		}
	}
	a.RuleValues = map[string]string{}
	a.RuleGroups = nil
	for _, g := range groups {
		value := g.Default
		if setting, ok := overrides[g.ID]; ok {
			value = setting
		}
		a.RuleGroups = append(a.RuleGroups, RuleSetting{ID: g.ID, Label: g.Label, Value: value})
		for _, tool := range g.Tools {
			a.RuleValues[tool] = value
		}
	}
	next := make([]string, 0, len(a.IncludeTools))
	for _, tool := range a.IncludeTools {
		if value, known := a.RuleValues[tool]; known && value != "off" {
			next = append(next, tool)
		}
	}
	a.IncludeTools = next
	raw, _ := json.Marshal(a.RuleValues)
	sum := sha256.Sum256(raw)
	a.RulesFingerprint = hex.EncodeToString(sum[:])
	return nil
}
func describeConnectorRule(tool *mcp.Tool, _ Admission) *mcp.Tool { copy := *tool; return &copy }

func normalizeRuleValue(value string) string {
	if value == "ask" {
		return "allow"
	}
	return value
}

func effectiveRuleGroups(groups []ConnectorRule) []ConnectorRule {
	for i := range groups {
		groups[i].Default = normalizeRuleValue(groups[i].Default)
		if groups[i].ID == "delete" || strings.HasSuffix(groups[i].ID, ":delete") {
			groups[i].Default = "off"
		}
	}
	return groups
}

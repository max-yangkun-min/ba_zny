package pack

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// APIFields selects named fields of an object or of each object in an array.
// A nil child selects a scalar value.
type APIFields map[string]APIFields

type APIRoute struct {
	Method   string    `json:"method"`
	Pattern  string    `json:"pattern"`
	Query    []string  `json:"query,omitempty"`
	Response APIFields `json:"response"`
}

type Permission struct {
	Name   string     `json:"name"`
	Label  string     `json:"label"`
	Note   string     `json:"note,omitempty"`
	Routes []APIRoute `json:"routes"`
}

func scalarFields(names ...string) APIFields {
	fields := make(APIFields, len(names))
	for _, name := range names {
		fields[name] = nil
	}
	return fields
}

var miniappSkillFields = scalarFields(
	"id", "name", "display_name", "description", "org_display_name", "install_count", "is_installed",
)

var miniappPermissions = []Permission{
	{Name: "http", Label: "通过服务器访问声明的外部地址", Routes: []APIRoute{}},
	{Name: "sessions.read", Label: "读取你的对话列表", Routes: []APIRoute{{
		Method: "GET", Pattern: "/api/sessions",
		Query: []string{"limit", "offset", "solution_id", "solution_registry_id", "chat_group_id"},
		Response: APIFields{
			"items": scalarFields("id", "intent", "created_at", "updated_at", "status", "pack"),
			"total": nil, "limit": nil, "offset": nil,
		},
	}}},
	{Name: "market.read", Label: "读取技能市场和你安装的技能", Routes: []APIRoute{
		{Method: "GET", Pattern: "/api/skill-store/catalog", Query: []string{"limit"},
			Response: APIFields{"skills": miniappSkillFields, "total": nil, "ok": nil}},
		{Method: "GET", Pattern: "/api/skills/installed", Response: miniappSkillFields},
	}},
	{Name: "me.read", Label: "读取你的显示名称和头像", Routes: []APIRoute{
		{Method: "GET", Pattern: "/api/auth/me", Response: scalarFields("display_name", "avatar_url")},
	}},
	{Name: "llm", Label: "调用模型", Note: "会消耗模型额度", Routes: []APIRoute{{
		Method: "POST", Pattern: "/api/llm/chat/completions",
		Response: APIFields{
			"id": nil, "object": nil, "created": nil, "model": nil, "system_fingerprint": nil, "service_tier": nil,
			"choices": {
				"index": nil, "finish_reason": nil,
				"message": {
					"role": nil, "content": nil, "refusal": nil,
					"tool_calls": {"id": nil, "type": nil, "function": scalarFields("name", "arguments")},
				},
			},
			"usage": scalarFields("prompt_tokens", "completion_tokens", "total_tokens"),
		},
	}}},
	{Name: "records.write", Label: "保存和删除你在此小程序中的记录", Routes: []APIRoute{}},
}

func (fields APIFields) clone() APIFields {
	if fields == nil {
		return nil
	}
	copy := make(APIFields, len(fields))
	for name, child := range fields {
		copy[name] = child.clone()
	}
	return copy
}

func (p Permission) clone() Permission {
	p.Routes = slices.Clone(p.Routes)
	for i := range p.Routes {
		p.Routes[i].Query = slices.Clone(p.Routes[i].Query)
		p.Routes[i].Response = p.Routes[i].Response.clone()
	}
	return p
}

func Permissions() []Permission {
	out := make([]Permission, 0, len(miniappPermissions))
	for _, permission := range miniappPermissions {
		out = append(out, permission.clone())
	}
	return out
}

func LookupPermission(name string) (Permission, bool) {
	for _, permission := range miniappPermissions {
		if permission.Name == name {
			return permission.clone(), true
		}
	}
	return Permission{}, false
}

func (m Manifest) validatePermissions(fields map[string]json.RawMessage) error {
	if m.Kind != "miniapp" {
		for key := range fields {
			if strings.EqualFold(key, "permissions") {
				return fmt.Errorf("只有小程序可以声明接口权限")
			}
		}
	}
	seen := make(map[string]bool, len(m.Permissions))
	for _, name := range m.Permissions {
		if _, ok := LookupPermission(name); !ok {
			return fmt.Errorf("不认识的接口权限：%s", name)
		}
		if seen[name] {
			return fmt.Errorf("重复的接口权限：%s", name)
		}
		seen[name] = true
	}
	return nil
}

func (m Manifest) resolvedPermissions(exclude []string) []Permission {
	out := make([]Permission, 0, len(m.Permissions))
	for _, name := range m.Permissions {
		if permission, ok := LookupPermission(name); ok && !slices.Contains(exclude, name) {
			out = append(out, permission)
		}
	}
	return out
}

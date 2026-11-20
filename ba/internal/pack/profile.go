// Package pack owns account pack composition shared by the shell and runner.
package pack

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
)

const MaxPackageBytes = 2 << 20

var namePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
var safeMatcher = regexp.MustCompile(`^[A-Za-z0-9_.:\-|*^$ ]*$`)

type Operation struct {
	Op        string `json:"op"`
	Target    string `json:"target,omitempty"`
	Region    string `json:"region,omitempty"`
	Component string `json:"component,omitempty"`
	After     string `json:"after,omitempty"`
	First     bool   `json:"first,omitempty"`
}
type Component struct {
	ID       string   `json:"id"`
	Title    string   `json:"title"`
	Kind     string   `json:"kind,omitempty"`
	Entry    string   `json:"entry,omitempty"`
	Regions  []string `json:"regions"`
	Reserved bool     `json:"reserved,omitempty"`
	Pack     string   `json:"pack,omitempty"`
}
type HookEntry struct {
	Type    string  `json:"type,omitempty"`
	Command string  `json:"command,omitempty"`
	Module  string  `json:"module,omitempty"`
	Timeout float64 `json:"timeout,omitempty"`
}
type HookRule struct {
	Matcher string      `json:"matcher,omitempty"`
	Hooks   []HookEntry `json:"hooks"`
}
type Collection struct {
	Name   string            `json:"name"`
	Title  string            `json:"title,omitempty"`
	Fields map[string]string `json:"fields"`
	Pack   string            `json:"pack,omitempty"`
}
type Trigger struct {
	ID       string          `json:"id"`
	On       string          `json:"on"`
	Function string          `json:"function"`
	Deliver  json.RawMessage `json:"deliver"`
}
type Limits struct {
	DailyWakeups          int `json:"daily_wakeups"`
	ConsecutiveEventTurns int `json:"consecutive_event_turns"`
}
type Appearance struct {
	Theme  string `json:"theme"`
	Detail string `json:"detail"`
}
type Style struct {
	Name  string `json:"name"`
	Title string `json:"title"`
}
type Landing struct {
	Component string `json:"component"`
	Href      string `json:"href"`
}
type Manifest struct {
	// adminHidden is derived from platform navigation, never accepted from a pack.
	adminHidden []string
	Kind        string                `json:"kind,omitempty"`
	Summary     string                `json:"summary,omitempty"`
	Preview     string                `json:"preview,omitempty"`
	Appearance  *Appearance           `json:"appearance,omitempty"`
	Landing     string                `json:"landing,omitempty"`
	Name        string                `json:"name"`
	Version     string                `json:"version"`
	Title       string                `json:"title"`
	Layout      []Operation           `json:"layout,omitempty"`
	Components  []Component           `json:"components,omitempty"`
	Regions     map[string][]string   `json:"regions,omitempty"`
	Persona     string                `json:"persona,omitempty"`
	Hooks       map[string][]HookRule `json:"hooks,omitempty"`
	Collections []Collection          `json:"collections,omitempty"`
	Triggers    []Trigger             `json:"triggers,omitempty"`
	Limits      *Limits               `json:"limits,omitempty"`
	Warnings    []string              `json:"-"`
}
type Package struct {
	Manifest Manifest          `json:"manifest"`
	Files    map[string]string `json:"files"`
	Source   string            `json:"source"`
	Enabled  bool              `json:"enabled"`
	Digest   string            `json:"digest"`
}
type Summary struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Title   string `json:"title"`
}
type Persona struct {
	Pack string `json:"pack"`
	Text string `json:"text"`
}
type HookConfig struct {
	Pack  string                `json:"pack"`
	Hooks map[string][]HookRule `json:"hooks"`
}
type Agent struct {
	Hooks       []HookConfig `json:"hooks"`
	Persona     []Persona    `json:"persona"`
	Collections []Collection `json:"collections"`
}
type Adjustment struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Visible bool   `json:"visible"`
	Region  string `json:"region"`
}
type Profile struct {
	Adjustments []Adjustment           `json:"adjustments"`
	Style       Style                  `json:"style"`
	Appearance  Appearance             `json:"appearance"`
	Landing     Landing                `json:"landing"`
	Version     string                 `json:"version"`
	Regions     map[string][]Component `json:"regions"`
	Hidden      []string               `json:"hidden"`
	Packs       []Summary              `json:"packs"`
	Agent       Agent                  `json:"agent"`
	Warnings    []string               `json:"warnings"`
}

func validName(name string) bool {
	return namePattern.MatchString(name) || strings.HasPrefix(name, "my-layout.") && namePattern.MatchString(strings.TrimPrefix(name, "my-layout."))
}
func FilePath(p string) bool {
	return p != "" && p != "." && !strings.HasPrefix(p, "/") && path.Clean(p) == p && p != ".." && !strings.HasPrefix(p, "../") && !strings.ContainsAny(p, "\\\x00")
}
func Parse(raw []byte, files map[string]string, builtin bool) (Manifest, error) {
	var m Manifest
	if len(raw) > MaxPackageBytes {
		return m, fmt.Errorf("百变包超过 2 MiB")
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("百变包清单格式错误: %w", err)
	}
	if !validName(m.Name) || strings.TrimSpace(m.Version) == "" || len(m.Version) > 100 || m.Title == "" {
		return m, fmt.Errorf("请填写有效的包名称、版本和标题")
	}
	if !builtin && (m.Name == "original" || len(m.Regions) > 0) {
		return m, fmt.Errorf("只有原版可以声明基础区域")
	}
	if m.Kind != "" && (m.Kind != "style" || !builtin) {
		return m, fmt.Errorf("只有内置风格可以声明 kind: style")
	}
	if m.Appearance != nil && (!slices.Contains([]string{"default", "military", "win98"}, m.Appearance.Theme) || !slices.Contains([]string{"normal", "lite"}, m.Appearance.Detail)) {
		return m, fmt.Errorf("风格外观设置无效")
	}
	if m.Preview != "" && !FilePath(m.Preview) {
		return m, fmt.Errorf("风格预览路径无效")
	}
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(raw, &fields)
	known := map[string]bool{}
	for _, k := range []string{"kind", "summary", "preview", "appearance", "landing", "name", "version", "title", "layout", "components", "regions", "persona", "hooks", "collections", "triggers", "limits"} {
		known[k] = true
	}
	for k := range fields {
		if !known[k] {
			m.Warnings = append(m.Warnings, "未知字段已忽略: "+k)
		}
	}
	sort.Strings(m.Warnings)
	size := len(raw)
	for p, v := range files {
		if !FilePath(p) {
			return m, fmt.Errorf("无效的包文件路径: %s", p)
		}
		size += len(v)
	}
	if size > MaxPackageBytes {
		return m, fmt.Errorf("百变包超过 2 MiB")
	}
	need := func(p string) bool { _, ok := files[p]; return FilePath(p) && ok }
	if m.Persona != "" && !need(m.Persona) {
		return m, fmt.Errorf("找不到角色说明文件")
	}
	if len(m.Components) > 0 && (m.Name == "my-layout" || strings.HasPrefix(m.Name, "my-layout.")) {
		return m, fmt.Errorf("个人布局不能声明页面")
	}
	ids := map[string]bool{}
	for _, c := range m.Components {
		if c.ID == "" || ids[c.ID] {
			return m, fmt.Errorf("组件名称为空或重复")
		}
		ids[c.ID] = true
		if !builtin && (c.Reserved || !strings.HasPrefix(c.ID, m.Name+".") || c.Kind != "iframe" || !need(c.Entry) || len(c.Regions) != 1 || c.Regions[0] != "nav") {
			return m, fmt.Errorf("包组件须使用包名前缀，并提供导航页面文件")
		}
	}
	for _, op := range m.Layout {
		if op.First && (op.After != "" || (op.Op != "move" && op.Op != "add")) {
			return m, fmt.Errorf("置顶只适用于新增或移动，不能同时指定排列参照")
		}
		if !slices.Contains([]string{"hide", "show", "add", "move"}, op.Op) {
			return m, fmt.Errorf("不支持的布局操作: %s", op.Op)
		}
		if (op.Op == "hide" || op.Op == "show") && op.Target == "" {
			return m, fmt.Errorf("请指定要调整的组件")
		}
		if (op.Op == "add" || op.Op == "move") && (op.Region == "" || (op.Component == "" && op.Target == "")) {
			return m, fmt.Errorf("请指定组件及区域")
		}
	}
	count := 0
	for _, rules := range m.Hooks {
		for _, r := range rules {
			if !safeMatcher.MatchString(r.Matcher) || strings.Count(r.Matcher, "*") > 2 {
				return m, fmt.Errorf("hook 匹配条件无效")
			}
			if _, e := regexp.Compile(r.Matcher); e != nil {
				return m, fmt.Errorf("hook 匹配条件无效")
			}
			for _, h := range r.Hooks {
				count++
				if h.Timeout < 0 {
					return m, fmt.Errorf("hook 超时必须大于零")
				}
				if h.Type != "" && h.Type != "command" {
					return m, fmt.Errorf("包 hook 只支持沙盒命令")
				}
			}
		}
	}
	if count > 32 {
		return m, fmt.Errorf("包 hook 最多 32 条")
	}
	for _, t := range m.Triggers {
		if !need(t.Function) {
			return m, fmt.Errorf("找不到触发器函数: %s", t.Function)
		}
	}
	return m, nil
}

func Resolve(original Manifest, packages []Package) Profile {
	p := resolve(original, packages)
	// The choices come from the style before personal changes, so a hidden choice
	// remains restorable and style-hidden entries cannot be added by the user.
	defaults := resolve(original, withoutPersonal(packages))
	p.Adjustments = []Adjustment{}
	regions := make([]string, 0, len(defaults.Regions))
	for region := range defaults.Regions {
		if region != "fixed" {
			regions = append(regions, region)
		}
	}
	sort.Strings(regions)
	seen := map[string]bool{}
	for _, region := range regions {
		for _, c := range defaults.Regions[region] {
			if c.Reserved || seen[c.ID] {
				continue
			}
			seen[c.ID] = true
			visible := false
			for _, cs := range p.Regions {
				if slices.ContainsFunc(cs, func(v Component) bool { return v.ID == c.ID }) {
					visible = true
					break
				}
			}
			p.Adjustments = append(p.Adjustments, Adjustment{c.ID, c.Title, visible, region})
		}
	}
	// Store grouping is an optional original control, even when initially off.
	if slices.ContainsFunc(defaults.Regions["nav"], func(c Component) bool {
		return slices.Contains([]string{"nav.skills", "nav.knowledge", "nav.apps"}, c.ID)
	}) && !seen["nav.store"] {
		visible := slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.ID == "nav.store" })
		p.Adjustments = append(p.Adjustments, Adjustment{"nav.store", "商店分组", visible, "nav"})
	}
	p.Version = ""
	raw, _ := json.Marshal(p)
	sum := sha256.Sum256(raw)
	p.Version = hex.EncodeToString(sum[:])[:12]
	return p
}

func resolve(original Manifest, packages []Package) Profile {
	p := Profile{Style: Style{"clean", "清爽版"}, Appearance: Appearance{"default", "normal"}, Landing: Landing{Href: "/chat"}, Regions: map[string][]Component{}, Hidden: []string{}, Packs: []Summary{}, Agent: Agent{Hooks: []HookConfig{}, Persona: []Persona{}, Collections: []Collection{}}, Warnings: []string{}}
	catalog := map[string]Component{}
	for _, c := range original.Components {
		catalog[c.ID] = c
	}
	for r, ids := range original.Regions {
		p.Regions[r] = []Component{}
		for _, id := range ids {
			p.Regions[r] = append(p.Regions[r], catalog[id])
		}
	}
	packages = slices.Clone(packages)
	order := map[string]int{"builtin": 0, "fixture": 1, "user": 2}
	sort.Slice(packages, func(i, j int) bool {
		a, b := packages[i], packages[j]
		// Account adjustments always run after every other user package.
		aLast, bLast := a.Source == "user" && strings.HasPrefix(a.Manifest.Name, "my-layout."), b.Source == "user" && strings.HasPrefix(b.Manifest.Name, "my-layout.")
		if aLast != bLast {
			return !aLast
		}
		if order[a.Source] != order[b.Source] {
			return order[a.Source] < order[b.Source]
		}
		return a.Manifest.Name < b.Manifest.Name
	})
	landing := ""
	hidden := map[string]bool{}
	for _, id := range original.adminHidden {
		hidden[id] = true
	}
	for _, pkg := range packages {
		if !pkg.Enabled {
			continue
		}
		m := pkg.Manifest
		if m.Kind == "style" {
			p.Style = Style{m.Name, m.Title}
			if m.Appearance != nil {
				p.Appearance = *m.Appearance
			}
			landing = m.Landing
		}
		p.Packs = append(p.Packs, Summary{m.Name, m.Version, m.Title})
		p.Warnings = append(p.Warnings, m.Warnings...)
		for _, c := range m.Components {
			if _, exists := catalog[c.ID]; exists {
				p.Warnings = append(p.Warnings, m.Name+": 组件名称已存在，已跳过 ("+c.ID+")")
				continue
			}
			c.Pack = m.Name
			catalog[c.ID] = c
		}
		for _, op := range m.Layout {
			id := op.Target
			if id == "" {
				id = op.Component
			}
			if slices.Contains(original.adminHidden, id) {
				continue
			}
			c, ok := catalog[id]
			warn := func(s string) {
				message := m.Name + ": " + s + " (" + id + ")"
				p.Warnings = append(p.Warnings, message)
			}
			if !ok {
				warn("未知组件，已跳过")
				continue
			}
			if c.Reserved {
				warn("保留入口不可调整")
				continue
			}
			region := op.Region
			if region == "" {
				for r, cs := range p.Regions {
					for _, v := range cs {
						if v.ID == id {
							region = r
						}
					}
				}
				if region == "" && len(c.Regions) > 0 {
					region = c.Regions[0]
				}
			}
			if _, exists := original.Regions[region]; !exists || region == "fixed" {
				warn("此区域暂不支持调整")
				continue
			}
			if !slices.Contains(c.Regions, region) {
				warn("组件不支持此区域")
				continue
			}
			if op.After != "" {
				found := false
				for _, v := range p.Regions[region] {
					if v.ID == op.After && v.ID != id {
						found = true
					}
				}
				if !found {
					// A user extension's own page must stay reachable when another
					// style hides its anchor, so it falls back to the end.
					if pkg.Source != "user" || c.Pack != m.Name {
						warn("排列参照组件不存在")
						continue
					}
					op.After = ""
				}
			}
			for r, cs := range p.Regions {
				p.Regions[r] = slices.DeleteFunc(cs, func(v Component) bool { return v.ID == id })
			}
			if op.Op == "hide" {
				hidden[id] = true
				continue
			}
			delete(hidden, id)
			cs := p.Regions[region]
			at := len(cs)
			if op.First {
				at = 0
			}
			if id == "nav.store" && op.Op == "show" && op.After == "" {
				for i, v := range cs {
					if slices.Contains([]string{"nav.skills", "nav.knowledge", "nav.apps"}, v.ID) {
						at = i
						break
					}
				}
			}
			if op.After != "" {
				for i, v := range cs {
					if v.ID == op.After {
						at = i + 1
					}
				}
			}
			p.Regions[region] = slices.Insert(cs, at, c)
		}
		if len(m.Hooks) > 0 {
			p.Agent.Hooks = append(p.Agent.Hooks, HookConfig{m.Name, m.Hooks})
		}
		if m.Persona != "" {
			p.Agent.Persona = append(p.Agent.Persona, Persona{m.Name, pkg.Files[m.Persona]})
		}
		for _, c := range m.Collections {
			c.Pack = m.Name
			p.Agent.Collections = append(p.Agent.Collections, c)
		}
	}
	for id := range hidden {
		p.Hidden = append(p.Hidden, id)
	}
	sort.Strings(p.Hidden)
	if landing != "" {
		c, ok := catalog[landing]
		href := map[string]string{"nav.home": "/chat", "nav.chats": "/chat", "nav.connectors": "/connectors", "nav.skills": "/skills", "nav.knowledge": "/knowledge", "nav.apps": "/app-market", "nav.factory": "/projects", "nav.group-chat": "/group-chat"}[landing]
		if ok && c.Kind == "iframe" && c.Pack == p.Style.Name {
			href = "/pack/" + c.Pack + "/" + c.ID
		}
		if slices.Contains(original.adminHidden, landing) {
			p.Warnings = append(p.Warnings, "本单位未开放此风格的入口，已返回首页。")
		} else if !ok || href == "" {
			p.Warnings = append(p.Warnings, "风格打开页面不存在，已返回首页 ("+landing+")")
		} else if slices.ContainsFunc(p.Regions["nav"], func(c Component) bool { return c.ID == landing }) {
			// Personal adjustments may hide the landing; keep /chat unless it is
			// still present in the final effective navigation.
			p.Landing = Landing{landing, href}
		}
	}
	return p
}

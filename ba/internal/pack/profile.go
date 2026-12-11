// Package pack owns account pack composition shared by the shell and runner.
package pack

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"
)

const MaxPackageBytes = 2 << 20
const MaxPlatformPackageBytes = 6 << 20

type Trust string

const (
	TrustBuiltin  Trust = "builtin"
	TrustPlatform Trust = "platform"
)

//go:embed nav-icons.json
var navIconsJSON []byte

var navIcons = func() map[string]string {
	var icons map[string]string
	if err := json.Unmarshal(navIconsJSON, &icons); err != nil {
		panic(err)
	}
	return icons
}()

type Locks struct {
	Style  bool     `json:"style,omitempty"`
	Hidden []string `json:"hidden,omitempty"`
}

var namePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
var safeMatcher = regexp.MustCompile(`^[A-Za-z0-9_.:\-|*^$ ]*$`)

type Operation struct {
	OpenMode  string  `json:"open_mode,omitempty"`
	Title     *string `json:"title,omitempty"`
	Icon      string  `json:"icon,omitempty"`
	Op        string  `json:"op"`
	Target    string  `json:"target,omitempty"`
	Region    string  `json:"region,omitempty"`
	Component string  `json:"component,omitempty"`
	After     string  `json:"after,omitempty"`
	First     bool    `json:"first,omitempty"`
}
type Component struct {
	TitleOverride bool     `json:"title_override,omitempty"`
	Icon          string   `json:"icon,omitempty"`
	ID            string   `json:"id"`
	Title         string   `json:"title"`
	Kind          string   `json:"kind,omitempty"`
	Entry         string   `json:"entry,omitempty"`
	URL           string   `json:"url,omitempty"`
	OpenMode      string   `json:"open_mode,omitempty"`
	Action        *Action  `json:"action,omitempty"`
	Regions       []string `json:"regions"`
	Reserved      bool     `json:"reserved,omitempty"`
	Pack          string   `json:"pack,omitempty"`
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
type TriggerDelivery struct {
	Missing string `json:"missing"`
	Title   string `json:"session_title"`
	Busy    string `json:"busy"`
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
type StyleSettings struct {
	Unavailable []string `json:"unavailable,omitempty"`
}

type MiniappSetting struct {
	Name string `json:"name"`
	Open bool   `json:"open"`
}

type CopyDefinition struct {
	Text     string `json:"text"`
	Hideable bool   `json:"hideable"`
}

type HomeSettings struct {
	Content        string   `json:"content"`
	FeaturedSkills []string `json:"featured_skills,omitempty"`
	Cases          []string `json:"cases,omitempty"`
}

type Manifest struct {
	SkillsMarketAndMine bool          `json:"skills_market_and_mine,omitempty"`
	Home                *HomeSettings `json:"home,omitempty"`
	HTTP                []HTTPRule    `json:"http,omitempty"`
	Ignored             []string      `json:"ignored,omitempty"`
	Icon                string        `json:"icon,omitempty"`
	copyDefinitions     map[string]CopyDefinition
	Styles              *StyleSettings        `json:"styles,omitempty"`
	Miniapps            []MiniappSetting      `json:"miniapps,omitempty"`
	DefaultStyle        string                `json:"default_style,omitempty"`
	Locks               *Locks                `json:"locks,omitempty"`
	Strings             map[string]string     `json:"strings,omitempty"`
	Kind                string                `json:"kind,omitempty"`
	Summary             string                `json:"summary,omitempty"`
	Preview             string                `json:"preview,omitempty"`
	Appearance          *Appearance           `json:"appearance,omitempty"`
	Name                string                `json:"name"`
	Version             string                `json:"version"`
	Title               string                `json:"title"`
	Layout              []Operation           `json:"layout,omitempty"`
	Components          []Component           `json:"components,omitempty"`
	Regions             map[string][]string   `json:"regions,omitempty"`
	Persona             string                `json:"persona,omitempty"`
	Hooks               map[string][]HookRule `json:"hooks,omitempty"`
	Permissions         []string              `json:"permissions,omitempty"`
	Collections         []Collection          `json:"collections,omitempty"`
	Triggers            []Trigger             `json:"triggers,omitempty"`
	Limits              *Limits               `json:"limits,omitempty"`
	Warnings            []string              `json:"-"`
}
type Package struct {
	storedName string
	Manifest   Manifest          `json:"manifest"`
	Files      map[string]string `json:"files"`
	Source     string            `json:"source"`
	Enabled    bool              `json:"enabled"`
	Digest     string            `json:"digest"`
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
	SkillsMarketAndMine bool                   `json:"skills_market_and_mine,omitempty"`
	Home                *HomeSettings          `json:"home,omitempty"`
	PermissionCatalog   []Permission           `json:"permission_catalog,omitempty"`
	Miniapps            []MiniappSummary       `json:"miniapps,omitempty"`
	StyleLocked         bool                   `json:"style_locked,omitempty"`
	Strings             map[string]string      `json:"strings,omitempty"`
	Adjustments         []Adjustment           `json:"adjustments"`
	Style               Style                  `json:"style"`
	Appearance          Appearance             `json:"appearance"`
	Version             string                 `json:"version"`
	Regions             map[string][]Component `json:"regions"`
	Hidden              []string               `json:"hidden"`
	Packs               []Summary              `json:"packs"`
	Agent               Agent                  `json:"agent"`
	Warnings            []string               `json:"warnings"`
}

func validName(name string) bool {
	return namePattern.MatchString(name) || strings.HasPrefix(name, "my-layout.") && namePattern.MatchString(strings.TrimPrefix(name, "my-layout."))
}
func FilePath(p string) bool {
	return p != "" && p != "." && !strings.HasPrefix(p, "/") && path.Clean(p) == p && p != ".." && !strings.HasPrefix(p, "../") && !strings.ContainsAny(p, "\\\x00")
}

func ReadStoredManifest(raw []byte) (Manifest, error) {
	m, _, err := decodeManifest(raw, false)
	return m, err
}

func decodeManifest(raw []byte, builtin bool) (Manifest, map[string]json.RawMessage, error) {
	var m Manifest
	wire := struct {
		*Manifest
		Copy json.RawMessage `json:"strings"`
		Home json.RawMessage `json:"home"`
	}{Manifest: &m}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return m, nil, fmt.Errorf("百变包清单格式错误: %w", err)
	}
	if m.Kind == "unit" && len(wire.Home) > 0 {
		if err := json.Unmarshal(wire.Home, &m.Home); err != nil {
			return m, nil, fmt.Errorf("首页设置格式错误: %w", err)
		}
	}
	if len(wire.Copy) > 0 {
		var err error
		if builtin && m.Name == "original" && m.Kind == "" {
			err = json.Unmarshal(wire.Copy, &m.copyDefinitions)
		} else {
			err = json.Unmarshal(wire.Copy, &m.Strings)
		}
		if err != nil {
			return m, nil, fmt.Errorf("百变包文案格式错误: %w", err)
		}
	}
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(raw, &fields)
	for key := range fields {
		switch key {
		case "home", "icon", "ignored", "styles", "miniapps", "skills_market_and_mine", "default_style", "locks", "strings", "kind", "summary", "preview", "appearance", "landing", "brand", "name", "version", "title", "layout", "components", "regions", "persona", "hooks", "collections", "triggers", "limits", "permissions", "http":
		default:
			m.Warnings = append(m.Warnings, "未知字段已忽略: "+key)
		}
	}
	for _, op := range m.Layout {
		if op.Op != "set" {
			continue
		}
		if op.Target == "right.files" {
			m.Warnings = append(m.Warnings, "文件区包含预览和原文等模式，不能改名或换图标: "+op.Target)
		}
		if op.Title != nil && strings.HasPrefix(op.Target, "sidebar.") {
			m.Warnings = append(m.Warnings, "侧栏角标只显示指标，不显示入口名称: "+op.Target)
		}
	}
	sort.Strings(m.Warnings)
	return m, fields, nil
}

func Parse(raw []byte, files map[string]string, trust Trust) (Manifest, error) {
	var m Manifest
	limit := MaxPackageBytes
	if trust == TrustPlatform {
		limit = MaxPlatformPackageBytes
	}
	size := len(raw)
	if size > limit {
		return m, fmt.Errorf("百变包超过 %d MiB", limit>>20)
	}
	for path, content := range files {
		if !FilePath(path) {
			return m, fmt.Errorf("无效的包文件路径: %s", path)
		}
		size += len(content)
		if size > limit {
			return m, fmt.Errorf("百变包超过 %d MiB", limit>>20)
		}
	}
	builtin := trust == TrustBuiltin
	if err := ValidateManifestKeys(raw); err != nil {
		return m, fmt.Errorf("百变包清单格式错误: %w", err)
	}
	m, fields, err := decodeManifest(raw, builtin)
	if err != nil {
		return m, err
	}
	if m.Name == "original" && (!builtin || m.Kind != "") {
		return m, fmt.Errorf("名称 original 供内置原版使用")
	}
	if !validName(m.Name) || (m.Kind != "unit" && strings.TrimSpace(m.Version) == "") || len(m.Version) > 100 || m.Title == "" {
		return m, fmt.Errorf("请填写有效的包名称、版本和标题")
	}
	if m.Name != "original" && len(m.Regions) > 0 && builtin {
		return m, fmt.Errorf("只有原版可以声明基础区域")
	}
	if (m.Name == UnitName || m.Kind == "unit") && (m.Name != "unit" || m.Kind != "unit" || trust != TrustPlatform) {
		return m, fmt.Errorf("只有单位包可以使用名称 unit 和 kind: unit")
	}
	if m.Kind != "" && m.Kind != "unit" && m.Kind != "style" && m.Kind != "miniapp" {
		return m, fmt.Errorf("百变包类型无效")
	}
	if trust == TrustPlatform && (m.Kind == "" || m.Name == "my-layout" || strings.HasPrefix(m.Name, "my-layout.")) {
		return m, fmt.Errorf("单位层只能安装单位底版、皮肤或小程序")
	}
	if m.Home != nil {
		switch m.Home.Content {
		case "scenarios", "skills", "cases":
		default:
			return m, fmt.Errorf("首页展示内容无效")
		}
		for _, ids := range [][]string{m.Home.FeaturedSkills, m.Home.Cases} {
			if len(ids) > 4 {
				return m, fmt.Errorf("首页最多选择 4 项技能或案例")
			}
			seen := map[string]bool{}
			for _, id := range ids {
				if strings.TrimSpace(id) != id || id == "" || utf8.RuneCountInString(id) > 256 || seen[id] {
					return m, fmt.Errorf("首页选择包含无效或重复的编号")
				}
				seen[id] = true
			}
		}
	}
	if err := m.validateHTTP(); err != nil {
		return m, err
	}
	if err := m.validatePermissions(fields); err != nil {
		return m, err
	}
	if m.DefaultStyle != "" && !namePattern.MatchString(m.DefaultStyle) {
		return m, fmt.Errorf("默认皮肤名称无效")
	}
	if m.Styles != nil {
		for _, name := range m.Styles.Unavailable {
			if !namePattern.MatchString(name) || name == m.DefaultStyle || (m.DefaultStyle == "" && name == builtinDefaultStyle) {
				return m, fmt.Errorf("默认皮肤必须可选，且皮肤名称必须有效")
			}
		}
	}
	seenApps := map[string]bool{}
	for _, app := range m.Miniapps {
		if !namePattern.MatchString(app.Name) || seenApps[app.Name] {
			return m, fmt.Errorf("小程序名称无效或重复: %s", app.Name)
		}
		seenApps[app.Name] = true
	}
	if m.Appearance != nil && (!slices.Contains([]string{"default", "military", "win98", "zny"}, m.Appearance.Theme) || !slices.Contains([]string{"normal", "lite"}, m.Appearance.Detail)) {
		return m, fmt.Errorf("皮肤外观设置无效")
	}
	need := func(p string) bool { _, ok := files[p]; return FilePath(p) && ok }
	if m.Preview != "" && !need(m.Preview) {
		return m, fmt.Errorf("找不到皮肤预览文件")
	}
	if m.Persona != "" && !need(m.Persona) {
		return m, fmt.Errorf("找不到角色说明文件")
	}
	if err := validateRetiredFields(fields, need); err != nil {
		return m, err
	}
	personalLayout := m.Name == "my-layout" || strings.HasPrefix(m.Name, "my-layout.")
	if len(m.Components) > 0 && personalLayout {
		return m, fmt.Errorf("个人布局不能声明页面")
	}
	normalizeRetiredActionRegions(&m)
	componentKinds := map[string]string{}
	for _, c := range m.Components {
		if _, duplicate := componentKinds[c.ID]; c.ID == "" || duplicate {
			return m, fmt.Errorf("组件名称为空或重复")
		}
		componentKinds[c.ID] = c.Kind
		legacyLink := m.Kind == "unit" && m.Name == UnitName && trust == TrustPlatform &&
			c.Kind == "link" && isLegacyLinkID(c.ID) && c.ID != legacyLinkPrefix
		if m.Name != "original" && (c.Reserved || (isLegacyLinkID(c.ID) && !legacyLink) ||
			(!legacyLink && !strings.HasPrefix(c.ID, m.Name+"."))) {
			return m, fmt.Errorf("包组件须使用包名前缀，旧外链编号仅供单位底版使用")
		}
		if c.Entry != "" && !need(c.Entry) {
			return m, fmt.Errorf("找不到包页面文件: %s", c.Entry)
		}
		if m.Name != "original" {
			if err := validatePackEntry(c, m.Components, need, m.Kind == "miniapp"); err != nil {
				return m, err
			}
		}
	}
	for _, op := range m.Layout {
		if op.First && (op.After != "" || (op.Op != "move" && op.Op != "add")) {
			return m, fmt.Errorf("置顶只适用于新增或移动，不能同时指定排列参照")
		}
		if !slices.Contains([]string{"hide", "show", "add", "move", "set"}, op.Op) {
			return m, fmt.Errorf("不支持的布局操作: %s", op.Op)
		}
		if personalLayout && (op.Op == "set" || op.Op == "add") {
			return m, fmt.Errorf("个人小改动只能隐藏、恢复或移动界面项")
		}
		if op.OpenMode != "" && (op.Op != "set" || !strings.HasPrefix(op.Target, "nav.") ||
			(op.OpenMode != "panel" && op.OpenMode != "window")) {
			return m, fmt.Errorf("只能调整原有导航入口的打开方式")
		}
		if op.Op == "set" {
			if op.Target == "" || (op.Title == nil && op.Icon == "" && op.OpenMode == "") || op.Region != "" || op.After != "" || op.Component != "" {
				return m, fmt.Errorf("请指定要改名或换图标的组件")
			}
			if op.Icon != "" && navIcons[op.Icon] == "" {
				return m, fmt.Errorf("未知的组件图标: %s", op.Icon)
			}
		}
		if (op.Op == "hide" || op.Op == "show") && op.Target == "" {
			return m, fmt.Errorf("请指定要调整的组件")
		}
		if op.Op == "add" || op.Op == "move" {
			id := op.Target
			if id == "" {
				id = op.Component
			}
			if op.Region == "" || id == "" {
				return m, fmt.Errorf("请指定组件及区域")
			}
			if componentKinds[id] == "action" && !validActionRegion(op.Region) {
				return m, errActionPlacement
			}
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
				if h.Module != "" && !need(h.Module) {
					return m, fmt.Errorf("找不到包 hook 文件: %s", h.Module)
				}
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
		var delivery TriggerDelivery
		if len(t.Deliver) > 0 {
			if err := json.Unmarshal(t.Deliver, &delivery); err != nil {
				return m, fmt.Errorf("触发器投递设置无效: %w", err)
			}
		}
	}
	m, err = applyManifestScope(m, fields, builtin)
	if err == nil && trust == TrustPlatform {
		_, _, err = encodePlatformPackage(m, files)
	}
	return m, err
}

// The retired fields remain recognized for import validation, but are never
// stored or applied to a profile.
type retiredBrand struct {
	Name                 string   `json:"name"`
	ProductName          string   `json:"product_name"`
	BrowserTitle         string   `json:"browser_title"`
	SoftwareFactoryTitle string   `json:"software_factory_title"`
	SkillEditorTitle     string   `json:"skill_editor_title"`
	Theme                string   `json:"theme"`
	Logo                 string   `json:"logo"`
	Favicon              string   `json:"favicon"`
	SoftwareFactoryLogo  string   `json:"software_factory_logo"`
	SkillEditorLogo      string   `json:"skill_editor_logo"`
	Logos                []string `json:"logos"`
}

func validateRetiredFields(fields map[string]json.RawMessage, need func(string) bool) error {
	for key, raw := range fields {
		switch {
		case strings.EqualFold(key, "brand"):
			var b retiredBrand
			if err := json.Unmarshal(raw, &b); err != nil {
				return fmt.Errorf("品牌设置格式无效: %w", err)
			}
			for _, name := range append([]string{b.Logo, b.Favicon, b.SoftwareFactoryLogo, b.SkillEditorLogo}, b.Logos...) {
				if name != "" && !need(name) {
					return fmt.Errorf("找不到包内品牌图片: %s", name)
				}
			}
		case strings.EqualFold(key, "landing"):
			var landing string
			if err := json.Unmarshal(raw, &landing); err != nil {
				return fmt.Errorf("落地页设置格式无效: %w", err)
			}
		}
	}
	return nil
}

func ignoredManifestFields(kind string, fields map[string]json.RawMessage) []string {
	allowed := []string{"name", "kind", "version", "title", "layout"}
	switch kind {
	case "unit":
		allowed = append(allowed, "components", "strings", "default_style", "locks", "styles", "miniapps", "home", "skills_market_and_mine")
	case "miniapp":
		allowed = append(allowed, "components", "summary", "icon", "persona", "hooks", "collections", "triggers", "limits", "permissions", "http")
	default:
		allowed = append(allowed, "appearance", "preview", "summary")
	}
	var ignored []string
	for key := range fields {
		if !slices.ContainsFunc(allowed, func(name string) bool { return strings.EqualFold(name, key) }) {
			ignored = append(ignored, key)
		}
	}
	slices.Sort(ignored)
	return ignored
}

func applyManifestScope(m Manifest, fields map[string]json.RawMessage, builtin bool) (Manifest, error) {
	if builtin {
		for key := range fields {
			if strings.EqualFold(key, "landing") || strings.EqualFold(key, "brand") {
				return m, fmt.Errorf("内置包不能声明 %s", key)
			}
		}
		if m.Name != "original" && m.Kind != "" {
			if ignored := ignoredManifestFields(m.Kind, fields); len(ignored) > 0 {
				return m, fmt.Errorf("内置包包含超出范围的字段: %s", strings.Join(ignored, "、"))
			}
		}
	} else {
		ignored := ignoredManifestFields(m.Kind, fields)
		if len(ignored) > 0 {
			for _, key := range ignored {
				delete(fields, key)
			}
			var err error
			m, _, err = decodeManifest(mustJSON(fields), false)
			if err != nil {
				return m, err
			}
			for _, key := range ignored {
				m.Warnings = append(m.Warnings, "已忽略字段: "+key)
			}
		}
	}
	if m.Name == "original" {
		return m, nil
	}
	if m.Kind == "miniapp" {
		if m.Icon != "" && !namePattern.MatchString(m.Icon) {
			return m, fmt.Errorf("小程序图标名称无效")
		}
		seen := map[string]bool{}
		for _, c := range m.Components {
			if c.Kind != "iframe" {
				continue
			}
			region := c.Regions[0]
			if seen[region] {
				return m, fmt.Errorf("小程序每个区域最多放置一个页面: %s", region)
			}
			seen[region] = true
		}
		if len(seen) == 0 {
			return m, fmt.Errorf("小程序须提供一个导航或右侧页面")
		}
	}
	ignoreOperation := func(op Operation) bool {
		return (op.Op == "set" && m.Kind != "unit") || m.Kind == "miniapp" ||
			(op.Op == "add" && m.Kind == "style")
	}
	ignoreComponent := func(c Component) bool {
		unitEntry := c.Kind == "link" || c.Kind == "action"
		return unitEntry != (m.Kind == "unit")
	}
	for _, op := range m.Layout {
		if ignoreOperation(op) {
			if builtin {
				return m, fmt.Errorf("内置包不能使用 %s", op.Op)
			}
			m.Warnings = append(m.Warnings, "已忽略布局操作: "+op.Op)
		}
	}
	for _, c := range m.Components {
		if ignoreComponent(c) {
			if builtin {
				return m, fmt.Errorf("内置包不能声明此组件: %s", c.ID)
			}
			m.Warnings = append(m.Warnings, "已忽略组件: "+c.ID)
		}
	}
	m.Layout = slices.DeleteFunc(m.Layout, ignoreOperation)
	m.Components = slices.DeleteFunc(m.Components, ignoreComponent)
	return m, nil
}

// Original copy definitions are also used when projecting stored manifests,
// whose raw values are retained for export and validation warnings.
func (m Manifest) validatedCopy(definitions map[string]CopyDefinition) Manifest {
	if len(m.Strings) == 0 {
		return m
	}
	valid := make(map[string]string, len(m.Strings))
	var warnings []string
	for key, value := range m.Strings {
		def, ok := definitions[key]
		switch {
		case !ok:
			warnings = append(warnings, "未知文案键已忽略: "+key)
		case value == "" && !def.Hideable:
			warnings = append(warnings, "此文案不可隐藏，已忽略空值: "+key)
		case utf8.RuneCountInString(value) > 500:
			warnings = append(warnings, "文案超过 500 字符，已忽略: "+key)
		default:
			valid[key] = value
		}
	}
	slices.Sort(warnings)
	m.Strings = valid
	if len(warnings) > 0 {
		m.Warnings = append(slices.Clone(m.Warnings), warnings...)
	}
	return m
}

func Resolve(original Manifest, packages []Package) Profile {
	p := resolve(original, packages)
	// Include every unit-open entry, including entries hidden by the skin.
	defaults := resolve(original, withoutPersonal(packages))
	base := resolve(original, slices.DeleteFunc(slices.Clone(packages), func(p Package) bool { return p.Source != "unit" }))
	for _, c := range original.Components {
		if c.ID == "sidebar.visits" || slices.Contains(base.Hidden, c.ID) || len(c.Regions) == 0 {
			continue
		}
		r := c.Regions[0]
		if !slices.ContainsFunc(base.Regions[r], func(other Component) bool { return c.ID == other.ID }) {
			base.Regions[r] = append(base.Regions[r], c)
		}
	}
	for region, list := range base.Regions {
		for _, c := range list {
			if !slices.ContainsFunc(defaults.Regions[region], func(other Component) bool { return c.ID == other.ID }) {
				defaults.Regions[region] = append(defaults.Regions[region], c)
			}
		}
	}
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
			if c.Reserved || seen[c.ID] || slices.Contains(base.Hidden, c.ID) {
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
	if !slices.Contains(base.Hidden, "nav.store") && slices.ContainsFunc(defaults.Regions["nav"], func(c Component) bool {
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
	p := Profile{Style: Style{"full", "完整版"}, Appearance: Appearance{"default", "normal"}, Regions: map[string][]Component{}, Hidden: []string{}, Packs: []Summary{}, Agent: Agent{Hooks: []HookConfig{}, Persona: []Persona{}, Collections: []Collection{}}, Warnings: []string{}}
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
	order := map[string]int{"unit": -1, "builtin": 0, "style": 0, "fixture": 1, "miniapp": 1, "user": 2}
	sort.SliceStable(packages, func(i, j int) bool {
		a, b := packages[i], packages[j]
		// Account adjustments always run after every other user package.
		aLast, bLast := a.Source == "user" && strings.HasPrefix(a.Manifest.Name, "my-layout."), b.Source == "user" && strings.HasPrefix(b.Manifest.Name, "my-layout.")
		if aLast != bLast {
			return !aLast
		}
		if order[a.Source] != order[b.Source] {
			return order[a.Source] < order[b.Source]
		}
		if a.Source == "miniapp" || b.Source == "miniapp" {
			if a.Source != b.Source {
				return a.Source < b.Source
			}
			return false
		}
		return a.Manifest.Name < b.Manifest.Name
	})
	hidden := map[string]bool{}
	// Visit statistics are recorded regardless of this optional display.
	unitHidden := map[string]bool{}
	if _, exists := catalog["sidebar.visits"]; exists && !slices.Contains(original.Regions["sidebar.badges"], "sidebar.visits") {
		unitHidden["sidebar.visits"] = true
	}
	for _, pkg := range packages {
		if pkg.Source == "miniapp" {
			if p.PermissionCatalog == nil {
				p.PermissionCatalog = Permissions()
			}
			app := pkg.Manifest.miniappSummary()
			app.HiddenByMe = !pkg.Enabled
			p.Miniapps = append(p.Miniapps, app)
		}
		if !pkg.Enabled {
			continue
		}
		m := pkg.Manifest
		if pkg.Source == "unit" {
			m = m.validatedCopy(original.copyDefinitions)
			p.Home = m.Home
			p.SkillsMarketAndMine = m.SkillsMarketAndMine
		}
		if pkg.Source == "builtin" || pkg.Source == "style" {
			p.Style = Style{m.Name, m.Title}
			if m.Appearance != nil {
				p.Appearance = *m.Appearance
			}
		}
		p.Packs = append(p.Packs, Summary{m.Name, m.Version, m.Title})
		p.Warnings = append(p.Warnings, m.Warnings...)
		for _, c := range m.Components {
			if (pkg.Source == "unit") != (c.Kind == "link" || c.Kind == "action") {
				continue
			}
			if c.Kind == "action" && (c.Action == nil || (c.Action.Type != "new_chat" && c.Action.Type != "open")) {
				p.Warnings = append(p.Warnings, "已忽略不支持的快捷按钮: "+c.ID)
				continue
			}
			if isLegacyLinkID(c.ID) {
				if pkg.Source != "unit" || m.Name != UnitName || c.Kind != "link" || c.ID == legacyLinkPrefix {
					p.Warnings = append(p.Warnings, m.Name+": 旧外链编号仅供单位底版使用 ("+c.ID+")")
					continue
				}
				c.Reserved = true
			}
			if _, exists := catalog[c.ID]; exists {
				p.Warnings = append(p.Warnings, m.Name+": 组件名称已存在，已跳过 ("+c.ID+")")
				continue
			}
			c.Pack = m.Name
			if pkg.Source == "miniapp" {
				c.Reserved = true
				if c.Icon == "" {
					c.Icon = m.Icon
				}
				for _, region := range c.Regions {
					p.Regions[region] = append(p.Regions[region], c)
				}
			}
			catalog[c.ID] = c
		}
		for _, op := range m.Layout {
			if (op.Op == "set" && pkg.Source != "unit") || (op.Op == "add" && pkg.Source == "style") || m.Kind == "miniapp" {
				continue
			}
			id := op.Target
			if id == "" {
				id = op.Component
			}
			if unitHidden[id] && pkg.Source != "unit" {
				if op.Op != "hide" {
					p.Warnings = append(p.Warnings, m.Name+": 单位已锁定隐藏此入口 ("+id+")")
				}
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
			if c.Reserved && !(pkg.Source == "unit" && isLegacyLinkID(c.ID)) {
				warn("保留入口不可调整")
				continue
			}
			if op.Op == "set" {
				if id == "right.files" {
					continue
				}
				if slices.Contains(original.Regions["fixed"], id) {
					warn("此区域暂不支持调整")
					continue
				}
				if op.Title != nil {
					c.Title, c.TitleOverride = *op.Title, true
				}
				if op.Icon != "" {
					c.Icon = op.Icon
				}
				if op.OpenMode != "" && c.Pack == "" && slices.Contains(c.Regions, "nav") {
					c.OpenMode = op.OpenMode
				}
				catalog[id] = c
				for _, cs := range p.Regions {
					for i := range cs {
						if cs[i].ID == id {
							cs[i] = c
						}
					}
				}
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
					if pkg.Source != "fixture" || c.Pack != m.Name {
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
				if pkg.Source == "unit" {
					unitHidden[id] = true
				}
				continue
			}
			delete(hidden, id)
			if pkg.Source == "unit" {
				delete(unitHidden, id)
			}
			cs := p.Regions[region]
			at := len(cs)
			if op.First {
				at = 0
			}
			if region == "composer" && op.Op == "show" && !op.First && op.After == "" {
				order := original.Regions[region]
				if index := slices.Index(order, id); index >= 0 {
					for _, next := range order[index+1:] {
						if position := slices.IndexFunc(cs, func(c Component) bool { return c.ID == next }); position >= 0 {
							at = position
							break
						}
					}
				}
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
		if pkg.Source == "unit" && m.Locks != nil {
			p.StyleLocked = m.Locks.Style
			for _, id := range m.Locks.Hidden {
				c, ok := catalog[id]
				if (c.Reserved && !(c.Pack == UnitName && isLegacyLinkID(id))) || slices.Contains(original.Regions["fixed"], id) {
					p.Warnings = append(p.Warnings, m.Name+": 无法锁定隐藏此入口 ("+id+")")
					continue
				}
				if !ok {
					p.Warnings = append(p.Warnings, m.Name+": 锁定的入口当前不存在 ("+id+")")
					if strings.HasPrefix(id, "composer.") {
						continue
					}
				}
				unitHidden[id], hidden[id] = true, true
				for r, cs := range p.Regions {
					p.Regions[r] = slices.DeleteFunc(cs, func(v Component) bool { return v.ID == id })
				}
			}
		}
		if pkg.Source == "unit" && len(m.Strings) > 0 {
			if p.Strings == nil {
				p.Strings = map[string]string{}
			}
			for key, value := range m.Strings {
				p.Strings[key] = value
			}
		}
		if pkg.Source == "unit" || pkg.Source == "style" {
			continue
		}
		if pkg.Source == "fixture" && len(m.Hooks) > 0 {
			p.Agent.Hooks = append(p.Agent.Hooks, HookConfig{m.Name, m.Hooks})
		}
		if pkg.Source == "fixture" && m.Persona != "" {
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
	return p
}

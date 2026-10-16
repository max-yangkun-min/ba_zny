package pluginconfig

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/google/jsonschema-go/jsonschema"
)

const Namespace = "cn.com.bladeai.agent"

var ErrInvalid = errors.New("配置未通过校验，请检查必填项和字段格式")
var ErrContract = errors.New("插件配置声明无效")
var ErrRequired = errors.New("请先填写插件配置")

func contractError(reason string) error { return fmt.Errorf("%w：%s", ErrContract, reason) }

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type Field struct {
	Scope  string `json:"scope"`
	Secret bool   `json:"secret"`
	Env    string `json:"env,omitempty"`
}
type Contract struct {
	Schema map[string]any
	Fields map[string]Field
}

// HasScope also handles plugins with no configuration declaration.
func (c *Contract) HasScope(scope string) bool {
	if c != nil {
		for _, field := range c.Fields {
			if field.Scope == scope {
				return true
			}
		}
	}
	return false
}

func packageJSON(root, relative string) (map[string]any, error) {
	if filepath.IsAbs(relative) {
		return nil, ErrContract
	}
	path, err := filepath.EvalSymlinks(filepath.Join(root, relative))
	if err != nil {
		return nil, ErrContract
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, ErrContract
	}
	rel, err := filepath.Rel(realRoot, path)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return nil, ErrContract
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, ErrContract
	}
	defer f.Close()
	var v map[string]any
	info, err := f.Stat()
	if err != nil || info.Size() > 256<<10 {
		return nil, ErrContract
	}
	if json.NewDecoder(f).Decode(&v) != nil || v == nil {
		return nil, ErrContract
	}
	return v, nil
}
func LoadContract(root string) (*Contract, error) {
	return loadContract(root, false)
}

// LoadConnectorContract is for independently validated local connector packages.
// Ordinary store plugins retain the non-empty configuration contract.
func LoadConnectorContract(root string) (*Contract, error) {
	return loadContract(root, true)
}

func loadContract(root string, connector bool) (*Contract, error) {
	manifest, err := packageJSON(root, "plugin.json")
	if err != nil {
		return nil, contractError("插件信息文件不可读")
	}
	ext, _ := manifest["extensions"].(map[string]any)
	blade, _ := ext[Namespace].(map[string]any)
	declaration, ok := blade["config"]
	if !ok {
		return nil, nil
	}
	decl, ok := declaration.(map[string]any)
	if !ok {
		return nil, contractError("config 应声明 schema 与 fields")
	}
	declaredFields, ok := decl["fields"].(map[string]any)
	if !ok {
		return nil, contractError("缺少 fields 字段映射")
	}
	for _, value := range declaredFields {
		field, ok := value.(map[string]any)
		if !ok {
			return nil, ErrContract
		}
		if _, ok := field["secret"].(bool); !ok {
			return nil, contractError("每个字段都需要声明 secret 为 true 或 false")
		}
	}
	raw, err := json.Marshal(declaration)
	if err != nil {
		return nil, ErrContract
	}
	var config struct {
		Schema string           `json:"schema"`
		Fields map[string]Field `json:"fields"`
	}
	if json.Unmarshal(raw, &config) != nil || config.Schema == "" || config.Fields == nil || len(config.Fields) == 0 && !connector {
		return nil, ErrContract
	}
	doc, err := packageJSON(root, config.Schema)
	if err != nil {
		return nil, contractError("配置 schema 文件缺失、不可读或超出包目录")
	}
	budget := 4096
	doc, err = bundle(root, config.Schema, doc, doc, 0, &budget)
	if err != nil {
		return nil, contractError("schema 引用应在包内且可展开，不支持外部或递归引用")
	}
	if dialect, ok := doc["$schema"].(string); ok && strings.TrimSuffix(dialect, "#") != "https://json-schema.org/draft/2020-12/schema" {
		return nil, ErrContract
	}
	props, ok := doc["properties"].(map[string]any)
	if !ok || len(props) != len(config.Fields) {
		return nil, contractError("fields 应与 schema 的顶层属性逐项对应")
	}
	used := map[string]bool{}
	for name, f := range config.Fields {
		if _, ok := props[name]; !ok || f.Scope != "global" && f.Scope != "personal" {
			return nil, contractError("字段应存在于 schema，scope 应为 global 或 personal")
		}
		if f.Scope == "personal" && f.Env != "" {
			return nil, contractError("个人字段通过逐次调用传递，无需声明 env")
		}
		if f.Scope == "global" && (!envName.MatchString(f.Env) || used[f.Env]) {
			return nil, contractError("全局字段需要合法且不重复的 env 名")
		}
		used[f.Env] = true
		if f.Secret {
			if p, ok := props[name].(map[string]any); ok {
				p["writeOnly"] = true
				delete(p, "default")
				delete(p, "examples")
			}
		}
	}
	scopes := map[string]bool{}
	for _, f := range config.Fields {
		scopes[f.Scope] = true
	}
	if len(scopes) > 1 {
		for _, keyword := range []string{"allOf", "anyOf", "oneOf", "if", "then", "else", "dependentRequired", "dependentSchemas"} {
			if _, ok := doc[keyword]; ok {
				return nil, contractError("全局与个人范围的条件请放在各自的对象字段内")
			}
		}
	}
	c := &Contract{doc, config.Fields}
	for _, scope := range []string{"global", "personal"} {
		if _, err := c.validator(scope); err != nil {
			return nil, ErrContract
		}
	}
	return c, nil
}

func bundle(root, file string, node, document map[string]any, depth int, budget *int) (map[string]any, error) {
	*budget--
	if depth > 64 || *budget < 0 {
		return nil, ErrContract
	}
	out := map[string]any{}
	if ref, ok := node["$ref"].(string); ok {
		u, err := url.Parse(ref)
		if err != nil || u.Scheme != "" || u.Host != "" {
			return nil, ErrContract
		}
		targetDoc := document
		targetFile := file
		if u.Path != "" {
			targetFile = filepath.Join(filepath.Dir(file), u.Path)
			targetDoc, err = packageJSON(root, targetFile)
			if err != nil {
				return nil, err
			}
		}
		var target any = targetDoc
		if u.Fragment != "" {
			if !strings.HasPrefix(u.Fragment, "/") {
				return nil, ErrContract
			}
			for _, part := range strings.Split(u.Fragment[1:], "/") {
				m, ok := target.(map[string]any)
				if !ok {
					return nil, ErrContract
				}
				target = m[strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~")]
			}
		}
		m, ok := target.(map[string]any)
		if !ok {
			return nil, ErrContract
		}
		expanded, err := bundle(root, targetFile, m, targetDoc, depth+1, budget)
		if err != nil {
			return nil, err
		}
		out = expanded
	}
	for key, value := range node {
		if key == "$ref" || key == "$id" || key == "$defs" || key == "definitions" {
			continue
		}
		if key == "default" || key == "examples" || key == "enum" || key == "const" {
			out[key] = value
			continue
		}
		v, err := bundleValue(root, file, value, document, depth+1, budget)
		if err != nil {
			return nil, err
		}
		if previous, exists := out[key]; exists {
			a, _ := json.Marshal(previous)
			b, _ := json.Marshal(v)
			if string(a) != string(b) {
				return nil, ErrContract
			}
		}
		out[key] = v
	}
	return out, nil
}
func bundleValue(root, file string, value any, doc map[string]any, depth int, budget *int) (any, error) {
	switch v := value.(type) {
	case map[string]any:
		return bundle(root, file, v, doc, depth, budget)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			b, err := bundleValue(root, file, item, doc, depth+1, budget)
			if err != nil {
				return nil, err
			}
			out[i] = b
		}
		return out, nil
	}
	return value, nil
}
func (c *Contract) ScopedSchema(scope string) map[string]any {
	raw, _ := json.Marshal(c.Schema)
	var doc map[string]any
	_ = json.Unmarshal(raw, &doc)
	props := doc["properties"].(map[string]any)
	count := 0
	for _, f := range c.Fields {
		if f.Scope == scope {
			count++
		}
	}
	if count == 0 {
		return map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false}
	}
	for name := range props {
		if c.Fields[name].Scope != scope {
			delete(props, name)
		}
	}
	required := []any{}
	if list, ok := doc["required"].([]any); ok {
		for _, name := range list {
			if f, ok := c.Fields[fmt.Sprint(name)]; ok && f.Scope == scope {
				required = append(required, name)
			}
		}
	}
	doc["required"] = required
	doc["additionalProperties"] = false
	return doc
}
func (c *Contract) validator(scope string) (*jsonschema.Resolved, error) {
	raw, _ := json.Marshal(c.ScopedSchema(scope))
	var schema jsonschema.Schema
	if err := json.Unmarshal(raw, &schema); err != nil {
		return nil, err
	}
	return schema.Resolve(nil)
}
func (c *Contract) validate(scope string, values map[string]any) error {
	schema, err := c.validator(scope)
	if err != nil {
		return ErrContract
	}
	if schema.Validate(values) != nil {
		return ErrInvalid
	}
	return nil
}
func (c *Contract) Environment(values map[string]any) map[string]string {
	env := map[string]string{}
	for name, value := range values {
		f := c.Fields[name]
		if f.Scope != "global" {
			continue
		}
		s, ok := value.(string)
		if !ok {
			raw, _ := json.Marshal(value)
			s = string(raw)
		}
		env[f.Env] = s
	}
	return env
}

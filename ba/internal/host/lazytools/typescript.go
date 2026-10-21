package lazytools

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// Identifier preserves ordinary names. The reserved _x escape prefix is
// itself escaped, so punctuation and literal escape text cannot collide.
func Identifier(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' && i > 0 || c == '_' && (i+1 == len(value) || value[i+1] != 'x') {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "_x%02x_", c)
		}
	}
	if b.Len() == 0 {
		return "_x_"
	}
	return b.String()
}

func Binding(tool Tool) Tool {
	_, _, err := Parse(tool.Tool)
	if err != nil {
		return tool
	}
	tool.CodeName = "ba." + strings.Join(ProgramPath(tool), ".")
	tool.Declaration = fmt.Sprintf("%s: (args: %s) => Promise<%s>", tool.CodeName, TypeScript(tool.InputSchema), ReturnType(tool))
	return tool
}

// ProgramPath is shared by discovery and the executable declaration builder.
func ProgramPath(tool Tool) []string {
	source, name, _ := Parse(tool.Tool)
	kind, group, _ := strings.Cut(source, ":")
	switch kind {
	case "platform":
		return []string{"platform", Identifier(group), Identifier(name)}
	case "skill":
		return []string{"userSkills", Identifier(group), Identifier(name)}
	default:
		return []string{"lazytools", Identifier(kind) + "_" + Identifier(group), Identifier(name)}
	}
}

func ReturnType(tool Tool) string {
	if tool.OutputSchema == nil {
		return "any"
	}
	return TypeScript(tool.OutputSchema)
}

// TypeScript preserves unknown schemas as unknown, never any. JSON Schema
// refinements (ranges, regex, uniqueness) remain the domain validator's job.
func TypeScript(schema any) string {
	data, err := json.Marshal(schema)
	if err != nil {
		return "unknown"
	}
	var root any
	if json.Unmarshal(data, &root) != nil {
		return "unknown"
	}
	return schemaType(root, root, map[string]bool{})
}
func schemaType(value, root any, refs map[string]bool) string {
	if value == true {
		return "unknown"
	}
	if value == false {
		return "never"
	}
	s, ok := value.(map[string]any)
	if !ok {
		return "unknown"
	}
	if ref, ok := s["$ref"].(string); ok {
		if !strings.HasPrefix(ref, "#/") || refs[ref] {
			return "unknown"
		}
		target := root
		for _, part := range strings.Split(ref[2:], "/") {
			m, ok := target.(map[string]any)
			if !ok {
				return "unknown"
			}
			target = m[strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~")]
		}
		refs[ref] = true
		result := schemaType(target, root, refs)
		delete(refs, ref)
		return result
	}
	if constant, exists := s["const"]; exists {
		return literal(constant)
	}
	if values, ok := s["enum"].([]any); ok {
		parts := []string{}
		for _, v := range values {
			parts = append(parts, literal(v))
		}
		if len(parts) == 0 {
			return "never"
		}
		return "(" + strings.Join(parts, " | ") + ")"
	}
	for _, key := range []string{"anyOf", "oneOf", "allOf"} {
		if values, ok := s[key].([]any); ok && len(values) > 0 {
			parts := []string{}
			for _, v := range values {
				parts = append(parts, schemaType(v, root, refs))
			}
			join := " | "
			if key == "allOf" {
				join = " & "
			}
			union := "(" + strings.Join(parts, join) + ")"
			if _, hasType := s["type"]; hasType || s["properties"] != nil {
				base := map[string]any{}
				for k, v := range s {
					if k != key {
						base[k] = v
					}
				}
				return "(" + schemaType(base, root, refs) + " & " + union + ")"
			}
			return union
		}
	}
	if types, ok := s["type"].([]any); ok {
		parts := []string{}
		for _, t := range types {
			copy := map[string]any{}
			for k, v := range s {
				copy[k] = v
			}
			copy["type"] = t
			parts = append(parts, schemaType(copy, root, refs))
		}
		return "(" + strings.Join(parts, " | ") + ")"
	}
	switch s["type"] {
	case "string":
		return "string"
	case "number", "integer":
		return "number"
	case "boolean":
		return "boolean"
	case "null":
		return "null"
	case "array":
		if tuple, ok := s["prefixItems"].([]any); ok {
			minimum := 0
			if n, ok := s["minItems"].(float64); ok {
				minimum = int(n)
			}
			maximum := -1
			if n, ok := s["maxItems"].(float64); ok {
				maximum = int(n)
			}
			if maximum >= 0 && minimum > maximum || s["items"] == false && minimum > len(tuple) {
				return "never"
			}
			parts := []string{}
			for i, v := range tuple {
				if maximum >= 0 && i >= maximum {
					break
				}
				item := schemaType(v, root, refs)
				if i >= minimum {
					item = "(" + item + ")?"
				}
				parts = append(parts, item)
			}
			if s["items"] != false && (maximum < 0 || maximum > len(tuple)) {
				rest := schemaType(s["items"], root, refs)
				// Large length refinements remain the runtime validator's job.
				if minimum > len(tuple) && minimum-len(tuple) <= 64 {
					for i := len(tuple); i < minimum; i++ {
						parts = append(parts, rest)
					}
				}
				if maximum >= 0 && maximum-len(parts) <= 64 {
					for i := len(parts); i < maximum; i++ {
						parts = append(parts, "("+rest+")?")
					}
				} else {
					parts = append(parts, "...("+rest+")[]")
				}
			}
			return "[" + strings.Join(parts, ", ") + "]"
		}
		return "(" + schemaType(s["items"], root, refs) + ")[]"
	case "object":
	default:
		if _, ok := s["properties"]; !ok {
			return "unknown"
		}
	}
	props, _ := s["properties"].(map[string]any)
	required := map[string]bool{}
	if values, ok := s["required"].([]any); ok {
		for _, v := range values {
			if key, ok := v.(string); ok {
				required[key] = true
			}
		}
	}
	if props == nil {
		props = map[string]any{}
	}
	for key := range required {
		if _, exists := props[key]; !exists {
			props[key] = true
		}
	}
	keys := []string{}
	for key := range props {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	parts := []string{}
	for _, key := range keys {
		optional := "?"
		if required[key] {
			optional = ""
		}
		parts = append(parts, fmt.Sprintf("%s%s: %s", literal(key), optional, schemaType(props[key], root, refs)))
	}
	if extra, exists := s["additionalProperties"]; !exists || extra != false {
		// An unknown index signature allows JSON Schema's default extra keys while
		// preserving declared property types.
		extraType := "unknown"
		if len(props) == 0 {
			extraType = schemaType(extra, root, refs)
		}
		parts = append(parts, "[key: string]: "+extraType)
	}
	if len(parts) == 0 {
		return "Record<string, never>"
	}
	return "{ " + strings.Join(parts, "; ") + " }"
}
func literal(value any) string {
	switch value.(type) {
	case nil, string, bool, float64:
		data, _ := json.Marshal(value)
		return string(data)
	default:
		return "unknown"
	}
}

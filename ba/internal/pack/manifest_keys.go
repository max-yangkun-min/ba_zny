package pack

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
)

// ValidateManifestKeys rejects ambiguous object members before unmarshalling
// into a struct or map can discard a value.
func ValidateManifestKeys(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return validateJSONValue(dec, reflect.TypeFor[Manifest](), 0, false)
}

func validateJSONValue(dec *json.Decoder, target reflect.Type, depth int, allowNull bool) error {
	// Match the standard JSON nesting limit before recursing over tokens.
	if depth > 10000 {
		return fmt.Errorf("百变包清单 JSON 嵌套过深")
	}
	token, err := dec.Token()
	if err != nil {
		return err
	}
	if token == nil && target != nil && !allowNull {
		return fmt.Errorf("百变包清单的已知字段包含无效的 null 值")
	}
	if target != nil && target.Kind() == reflect.Pointer {
		target = target.Elem()
	}
	switch token {
	case json.Delim('{'):
		seen := map[string]struct{}{}
		for dec.More() {
			token, err := dec.Token()
			if err != nil {
				return err
			}
			key := token.(string)
			member, child := manifestMember(target, key)
			if _, exists := seen[member]; exists {
				return fmt.Errorf("百变包清单包含重复字段: %q", key)
			}
			seen[member] = struct{}{}
			if err := validateJSONValue(dec, child, depth+1, nullablePackageField(target, member)); err != nil {
				return err
			}
		}
	case json.Delim('['):
		var child reflect.Type
		if target != nil && (target.Kind() == reflect.Array || target.Kind() == reflect.Slice) {
			child = target.Elem()
		}
		for dec.More() {
			if err := validateJSONValue(dec, child, depth+1, false); err != nil {
				return err
			}
		}
	default:
		return nil
	}
	_, err = dec.Token()
	return err
}

// Only explicit clearing of whole settings is allowed. Map values and array
// elements must retain their declared type.
func nullablePackageField(target reflect.Type, member string) bool {
	switch target {
	case reflect.TypeFor[Manifest]():
		return unitPatchField(member)
	case reflect.TypeFor[PackageInput]():
		return member == "files"
	case reflect.TypeFor[UnitDelivery]():
		return member == "styles" || member == "miniapps"
	default:
		return false
	}
}

// Map keys and unknown fields retain their spelling. Only known struct
// fields have case-insensitive aliases in encoding/json.
func manifestMember(target reflect.Type, key string) (string, reflect.Type) {
	if target == nil {
		return key, nil
	}
	switch target.Kind() {
	case reflect.Map:
		return key, target.Elem()
	case reflect.Struct:
		if target == reflect.TypeFor[Manifest]() {
			switch {
			case strings.EqualFold(key, "brand"):
				return "brand", reflect.TypeFor[retiredBrand]()
			case strings.EqualFold(key, "landing"):
				return "landing", reflect.TypeFor[string]()
			}
		}
		for i := range target.NumField() {
			field := target.Field(i)
			name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			if !field.IsExported() || name == "-" {
				continue
			}
			if name == "" {
				name = field.Name
			}
			if strings.EqualFold(key, name) {
				// The runner decodes this RawMessage as a struct after installation.
				if target == reflect.TypeFor[Trigger]() && field.Name == "Deliver" {
					return name, reflect.TypeFor[TriggerDelivery]()
				}
				return name, field.Type
			}
		}
	}
	return key, nil
}

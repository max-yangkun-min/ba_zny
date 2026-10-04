package pycompat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// ReprOrdered keeps the source JSON object's key order, including nested objects.
func ReprOrdered(raw []byte) (string, error) { return ordered(raw, true, nil) }

// DumpsOrdered matches json.dumps(ensure_ascii=False), omitting only top keys.
func DumpsOrdered(raw []byte, omitTopKeys ...string) (string, error) {
	omit := make(map[string]bool, len(omitTopKeys))
	for _, key := range omitTopKeys {
		omit[key] = true
	}
	return ordered(raw, false, omit)
}
func ordered(raw []byte, repr bool, omit map[string]bool) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	result, err := orderedValue(dec, repr, omit)
	if err != nil {
		return "", err
	}
	if _, err = dec.Token(); err != io.EOF {
		if err == nil {
			err = fmt.Errorf("trailing JSON value")
		}
		return "", err
	}
	return result, nil
}
func orderedValue(dec *json.Decoder, repr bool, omit map[string]bool) (string, error) {
	token, err := dec.Token()
	if err != nil {
		return "", err
	}
	if delim, ok := token.(json.Delim); ok {
		var parts []string
		switch delim {
		case '{':
			keys := map[string]int{}
			for dec.More() {
				token, err := dec.Token()
				if err != nil {
					return "", err
				}
				key, ok := token.(string)
				if !ok {
					return "", fmt.Errorf("invalid object key")
				}
				value, err := orderedValue(dec, repr, nil)
				if err != nil {
					return "", err
				}
				if omit[key] {
					continue
				}
				quoted := string(JSONString(key))
				if repr {
					quoted = StringRepr(key)
				}
				part := quoted + ": " + value
				if index, ok := keys[key]; ok {
					parts[index] = part
				} else {
					keys[key] = len(parts)
					parts = append(parts, part)
				}
			}
			if _, err := dec.Token(); err != nil {
				return "", err
			}
			return "{" + strings.Join(parts, ", ") + "}", nil
		case '[':
			for dec.More() {
				value, err := orderedValue(dec, repr, nil)
				if err != nil {
					return "", err
				}
				parts = append(parts, value)
			}
			if _, err := dec.Token(); err != nil {
				return "", err
			}
			return "[" + strings.Join(parts, ", ") + "]", nil
		default:
			return "", fmt.Errorf("unexpected JSON delimiter")
		}
	}
	if repr {
		return Repr(token), nil
	}
	switch value := token.(type) {
	case string:
		return string(JSONString(value)), nil
	case json.Number:
		return NumberJSON(string(value)), nil
	case bool:
		if value {
			return "true", nil
		}
		return "false", nil
	default:
		return "null", nil
	}
}

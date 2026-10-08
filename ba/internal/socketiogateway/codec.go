package socketiogateway

import (
	"encoding/base64"
	"errors"
	"github.com/zishang520/socket.io/v3/pkg/types"
)

type wireValue struct {
	Value       any      `json:"value"`
	Attachments []string `json:"attachments"`
}

func encode(value any) wireValue {
	buffers := []string{}
	var walk func(any) any
	walk = func(v any) any {
		switch x := v.(type) {
		case types.BufferInterface:
			return walk(x.Bytes())
		case []byte:
			i := len(buffers)
			buffers = append(buffers, base64.StdEncoding.EncodeToString(x))
			return []any{"bytes", i}
		case []any:
			items := make([]any, len(x))
			for i, v := range x {
				items[i] = walk(v)
			}
			return []any{"list", items}
		case map[string]any:
			items := []any{}
			for k, v := range x {
				items = append(items, []any{k, walk(v)})
			}
			return []any{"dict", items}
		default:
			return []any{"value", v}
		}
	}
	result := walk(value)
	return wireValue{result, buffers}
}
func decode(w wireValue) (any, error) {
	var walk func(any) (any, error)
	walk = func(v any) (any, error) {
		node, ok := v.([]any)
		if !ok || len(node) != 2 {
			return nil, errors.New("invalid socket value")
		}
		switch node[0] {
		case "value":
			return node[1], nil
		case "bytes":
			i, ok := node[1].(float64)
			if !ok || i < 0 || int(i) >= len(w.Attachments) || i != float64(int(i)) {
				return nil, errors.New("invalid socket attachment")
			}
			b, err := base64.StdEncoding.DecodeString(w.Attachments[int(i)])
			return types.NewBytesBuffer(b), err
		case "list":
			list, ok := node[1].([]any)
			if !ok {
				return nil, errors.New("invalid socket list")
			}
			out := make([]any, len(list))
			for i, x := range list {
				v, err := walk(x)
				if err != nil {
					return nil, err
				}
				out[i] = v
			}
			return out, nil
		case "dict":
			list, ok := node[1].([]any)
			if !ok {
				return nil, errors.New("invalid socket map")
			}
			out := map[string]any{}
			for _, x := range list {
				p, ok := x.([]any)
				if !ok || len(p) != 2 {
					return nil, errors.New("invalid socket pair")
				}
				k, ok := p[0].(string)
				if !ok {
					return nil, errors.New("invalid socket key")
				}
				v, err := walk(p[1])
				if err != nil {
					return nil, err
				}
				out[k] = v
			}
			return out, nil
		}
		return nil, errors.New("unknown socket value")
	}
	return walk(w.Value)
}

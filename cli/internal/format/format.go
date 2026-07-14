// Package format 把响应数据渲染成默认文本 / JSON / jq 裁剪后的形式。
package format

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/itchyny/gojq"
)

// Options 由 cobra root 的全局 flag 填充。
type Options struct {
	JSON        bool
	JQ          string
	CompactJSON bool
}

// Render 是统一出口：默认走 textFn(可读文本)；--json 走 JSON；--jq 在 JSON 之上裁剪。
//
// textFn 接收原始数据，返回纯文本。data 可以是 struct / map / slice，会被 json.Marshal 后喂给 gojq。
func Render(w io.Writer, opts Options, data any, textFn func(any) string) error {
	if opts.JQ != "" {
		return renderJQ(w, data, opts.JQ)
	}
	if opts.JSON {
		return renderJSON(w, data, opts.CompactJSON)
	}
	_, err := io.WriteString(w, textFn(data))
	return err
}

func renderJSON(w io.Writer, data any, compact bool) error {
	enc := json.NewEncoder(w)
	if !compact {
		enc.SetIndent("", "  ")
	}
	return enc.Encode(data)
}

func renderJQ(w io.Writer, data any, expr string) error {
	query, err := gojq.Parse(expr)
	if err != nil {
		return fmt.Errorf("invalid --jq expression: %w", err)
	}
	// 先把 data 走 json 一遍标准化（time.Time 等转为字符串），让 gojq 操作纯 JSON 类型。
	raw, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("encode data for --jq: %w", err)
	}
	var input any
	if err := json.Unmarshal(raw, &input); err != nil {
		return fmt.Errorf("decode data for --jq: %w", err)
	}
	iter := query.Run(input)
	for {
		v, ok := iter.Next()
		if !ok {
			break
		}
		if errV, isErr := v.(error); isErr {
			return fmt.Errorf("--jq runtime error: %w", errV)
		}
		if err := printJQValue(w, v); err != nil {
			return err
		}
	}
	return nil
}

func printJQValue(w io.Writer, v any) error {
	switch x := v.(type) {
	case nil:
		_, err := fmt.Fprintln(w, "null")
		return err
	case string:
		_, err := fmt.Fprintln(w, x)
		return err
	case bool, float64, int, int64:
		_, err := fmt.Fprintln(w, x)
		return err
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(w, string(b))
		return err
	}
}

// PrependLabel 帮助渲染 `Label: value` 行。空值跳过，保持输出紧凑。
func PrependLabel(b *strings.Builder, label, value string) {
	if value == "" {
		return
	}
	fmt.Fprintf(b, "%-10s %s\n", label+":", value)
}

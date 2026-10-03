package loop

import (
	"encoding/json"
	"testing"
)

func TestToolArgumentsRetainTolerantParsing(t *testing.T) {
	for _, test := range []struct{ name, raw, want string }{
		{"object", `{"city":"上海","limit":3}`, `{"city":"上海","limit":3}`},
		{"fenced", "参数如下：\n```json\n{\"city\":\"上海\"}\n```", `{"city":"上海"}`},
		{"wrapped", `参数如下：{"city":"上海"}。完毕`, `{"city":"上海"}`},
		{"truncated-tail", `{"city":"上海","filters":{"status":"open"}`, `{"city":"上海","filters":{"status":"open"}}`},
		{"empty", "  ", `{}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			result, err := parseToolArguments(test.raw)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := json.Marshal(result)
			var expected any
			_ = json.Unmarshal([]byte(test.want), &expected)
			want, _ := json.Marshal(expected)
			if string(got) != string(want) {
				t.Fatalf("got=%s want=%s", got, want)
			}
		})
	}
	for _, raw := range []string{`{"city": nope, "status":"open"}`, `[]`, `null`, `{"path":`, `{"path":"value" ,`, `{"a":[1}`, `{"city":"long unterminated value`} {
		if value, err := parseToolArguments(raw); err == nil {
			t.Fatalf("invalid arguments accepted: %q -> %#v", raw, value)
		}
	}
}

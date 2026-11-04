package server

import (
	"encoding/json"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func TestPreparedOptionsMatchPythonWireContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/prepared_queue_options.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name       string          `json:"name"`
		Input      json.RawMessage `json:"input"`
		Valid      bool            `json:"valid"`
		Normalized json.RawMessage `json:"normalized"`
	}
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			got, err := normalizePreparedOptions(c.Input)
			if (err == nil) != c.Valid {
				t.Fatalf("valid=%v error=%v input=%s", c.Valid, err, c.Input)
			}
			if !c.Valid {
				return
			}
			var expected, actual any
			if err = json.Unmarshal(c.Normalized, &expected); err != nil {
				t.Fatal(err)
			}
			if err = json.Unmarshal(got, &actual); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(expected, actual) {
				t.Fatalf("Go=%s Python=%s", got, c.Normalized)
			}
			if c.Name == "context" && !strings.Contains(string(got), "9007199254740993") {
				t.Fatalf("integer precision lost: %s", got)
			}
		})
	}
}
func TestPreparedAttachmentBudgetCountsUTF8WithoutChangingLiteralEscapes(t *testing.T) {
	for _, c := range []struct {
		name, content string
		count         int
		valid         bool
	}{
		{"unicode separators", strings.Repeat("\u2028", 52000), 1, true},
		{"literal slash-u", strings.Repeat(`\u2028`, 6000), 7, false},
		{"utf8 total", strings.Repeat("汉", 60000), 2, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			attachments := []any{}
			for n := 0; n < c.count; n++ {
				attachments = append(attachments, map[string]any{"id": strconv.Itoa(n), "label": "L", "content": c.content})
			}
			raw, _ := json.Marshal(map[string]any{"context_attachments": attachments})
			_, err := normalizePreparedOptions(raw)
			if (err == nil) != c.valid {
				t.Fatalf("valid=%v error=%v", c.valid, err)
			}
		})
	}
}

func TestTextContextPreparedOptionsPreserveProjectionFormat(t *testing.T) {
	raw := json.RawMessage(`{"context_attachments":[{"id":"directory","label":"目录","content":"# 目录","update_format":"diff"}]}`)
	got, err := normalizePreparedOptions(raw)
	if err != nil || !strings.Contains(string(got), `"update_format":"diff"`) {
		t.Fatalf("text context lost: %s %v", got, err)
	}
	_, err = normalizePreparedOptions(json.RawMessage(`{"context_attachments":[{"id":"directory","label":"目录","content":"text","update_format":"invalid"}]}`))
	if err == nil {
		t.Fatal("invalid projection format accepted")
	}
}

func TestPreparedHeadlessInput(t *testing.T) {
	for _, raw := range []string{`{"headless":true,"queue_when_running":false}`, `{"headless":false}`} {
		got, err := normalizePreparedOptions(json.RawMessage(raw))
		if err != nil || !strings.Contains(string(got), `"headless":`) {
			t.Fatalf("headless option lost: %s %v", got, err)
		}
	}
	if _, err := normalizePreparedOptions(json.RawMessage(`{"headless":"true"}`)); err == nil {
		t.Fatal("non-boolean headless accepted")
	}
}

func TestPreparedContextRevocation(t *testing.T) {
	for _, tc := range []struct {
		content string
		valid   bool
	}{
		{`{"id":"board","label":"Board","content":"","action":"remove"}`, true},
		{`{"id":"board","label":"Board","content":"old","action":"remove"}`, false},
		{`{"id":"board","label":"Board","content":"","action":"remove","update_format":"diff"}`, false},
		{`{"id":"board","label":"Board","content":"","action":"remove","data":{}}`, false},
		{`{"id":"board","label":"Board","content":""}`, false},
		{`{"id":"board","label":"Board","action":"remove"}`, false},
	} {
		_, err := normalizePreparedOptions(json.RawMessage(`{"context_attachments":[` + tc.content + `]}`))
		if (err == nil) != tc.valid {
			t.Fatalf("%s: valid=%v err=%v", tc.content, tc.valid, err)
		}
	}
}

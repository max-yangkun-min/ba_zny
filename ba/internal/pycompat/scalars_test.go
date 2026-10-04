package pycompat

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestPythonGolden(t *testing.T) {
	raw, err := os.ReadFile("testdata/golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct {
		Numbers []struct {
			Raw, Str, JSON string
			Truthy         bool
		}
		Strings []struct{ Value, Repr, JSON string }
		Times   []struct{ Input, Output string }
		Values  []struct {
			Raw, Str, Repr, JSON string
			OrderedRepr          string `json:"ordered_repr"`
			OmittedJSON          string `json:"omitted_json"`
			Truthy               bool
		}
	}
	if err = json.Unmarshal(raw, &golden); err != nil {
		t.Fatal(err)
	}
	for _, row := range golden.Numbers {
		t.Run("number/"+row.Raw, func(t *testing.T) {
			if got := NumberStr(row.Raw); got != row.Str {
				t.Fatalf("str=%q want %q", got, row.Str)
			}
			if got := NumberJSON(row.Raw); got != row.JSON {
				t.Fatalf("json=%q want %q", got, row.JSON)
			}
			if got := Truthy(json.Number(row.Raw)); got != row.Truthy {
				t.Fatalf("truthy=%v want %v", got, row.Truthy)
			}
		})
	}
	for i, row := range golden.Strings {
		t.Run(string(rune('a'+i)), func(t *testing.T) {
			if got := StringRepr(row.Value); got != row.Repr {
				t.Fatalf("repr=%q want %q", got, row.Repr)
			}
			if got := string(JSONString(row.Value)); got != row.JSON {
				t.Fatalf("json=%q want %q", got, row.JSON)
			}
		})
	}
	for _, row := range golden.Values {
		dec := json.NewDecoder(bytes.NewBufferString(row.Raw))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			t.Fatal(err)
		}
		want := ""
		if row.Truthy {
			want = row.Str
		}
		if got := StrOrEmpty(value); got != want {
			t.Fatalf("str-or-empty(%s)=%q want %q", row.Raw, got, want)
		}
	}

	for _, row := range golden.Times {
		value, err := time.Parse(time.RFC3339Nano, row.Input)
		if err != nil {
			t.Fatal(err)
		}
		if got := ISOFormat(value); got != row.Output {
			t.Fatalf("time=%q want %q", got, row.Output)
		}
	}
	for _, row := range golden.Values {
		dec := json.NewDecoder(bytes.NewBufferString(row.Raw))
		dec.UseNumber()
		var value any
		if err = dec.Decode(&value); err != nil {
			t.Fatal(err)
		}
		if got := Str(value); got != row.Str {
			t.Fatalf("str(%s)=%q want %q", row.Raw, got, row.Str)
		}
		if got := Repr(value); got != row.Repr {
			t.Fatalf("repr(%s)=%q want %q", row.Raw, got, row.Repr)
		}
		if got := Truthy(value); got != row.Truthy {
			t.Fatalf("truthy(%s)=%v want %v", row.Raw, got, row.Truthy)
		}
		if got, err := ReprOrdered([]byte(row.Raw)); err != nil || got != row.OrderedRepr {
			t.Fatalf("ordered repr=%q err=%v want %q", got, err, row.OrderedRepr)
		}
		if got, err := DumpsOrdered([]byte(row.Raw)); err != nil || got != row.JSON {
			t.Fatalf("json=%q err=%v want %q", got, err, row.JSON)
		}
		if got, err := DumpsOrdered([]byte(row.Raw), "tool_call_id"); err != nil || got != row.OmittedJSON {
			t.Fatalf("omitted json=%q err=%v want %q", got, err, row.OmittedJSON)
		}
	}
}

package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestRenderHTMLSharedPythonContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/html_render_contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name       string
		Arguments  map[string]any
		HTMLRepeat int `json:"html_repeat"`
		Result     struct {
			IsError bool `json:"is_error"`
			Payload map[string]any
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range cases {
		t.Run(fixture.Name, func(t *testing.T) {
			if fixture.HTMLRepeat > 0 {
				fixture.Arguments["html"] = strings.Repeat(fixture.Arguments["html"].(string), fixture.HTMLRepeat)
			}
			for _, runtimeType := range []string{"sandbox", "daemon"} {
				// Nil API and execution make any callback, filesystem or command
				// access fail. Both execution environments share the pure formatter.
				d := &Dispatcher{spec: serverapi.RunSpec{RuntimeType: runtimeType}}
				for _, name := range []string{"RenderHtml", "builtin:RenderHtml"} {
					result := d.Call(context.Background(), "root", name, "html", fixture.Arguments)
					var payload map[string]any
					if err := json.Unmarshal([]byte(result.Output), &payload); err != nil {
						t.Fatal(err)
					}
					if fixture.HTMLRepeat > 0 && !result.IsError {
						ui := payload["_meta"].(map[string]any)["ui"].(map[string]any)
						hash := sha256.Sum256([]byte(ui["resourceHTML"].(string)))
						delete(ui, "resourceHTML")
						ui["resourceHTML_sha256"] = hex.EncodeToString(hash[:])
					}
					if result.IsError != fixture.Result.IsError || !reflect.DeepEqual(payload, fixture.Result.Payload) {
						t.Fatalf("%s/%s result=%v error=%v; want=%v error=%v", runtimeType, name, payload, result.IsError, fixture.Result.Payload, fixture.Result.IsError)
					}
					if result.Metadata != nil || len(result.ExtraContent) != 0 || len(result.AppendRecords) != 0 || result.Pause != nil || result.Terminal != nil || result.Interrupted {
						t.Fatalf("formatter produced extra effects: %+v", result)
					}
				}
			}
		})
	}
}

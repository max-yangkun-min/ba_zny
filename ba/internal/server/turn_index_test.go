package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

func TestTurnIndexPythonFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/turn_index.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name     string
		History  string
		Turns    []projections.TurnProjection
		External map[string]*string
		Expected []SessionTurnIndexItem
	}
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			for i := range c.Turns {
				turn := &c.Turns[i]
				if turn.Role != projections.RoleUser {
					continue
				}
				for j := range turn.Blocks {
					b := &turn.Blocks[j]
					if b.Type != projections.ContentText {
						continue
					}
					if ref, ok := b.Content.(string); ok && strings.HasPrefix(ref, "__FILE__:") {
						if value := c.External[ref]; value != nil {
							b.Content = *value
						} else {
							b.Content = ""
						}
					}
				}
			}
			if c.History != "" {
				workspace := t.TempDir()
				root := filepath.Join(workspace, "s1", ".blade", "history")
				if err := os.MkdirAll(root, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(c.History), 0600); err != nil {
					t.Fatal(err)
				}
				for reference, value := range c.External {
					if value == nil {
						continue
					}
					if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(root, "tool-results", strings.TrimPrefix(reference, "__FILE__:")), []byte(*value), 0600); err != nil {
						t.Fatal(err)
					}
				}
				projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
				if err != nil {
					t.Fatal(err)
				}
				handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
				if err != nil {
					t.Fatal(err)
				}
				response := httptest.NewRecorder()
				handler.TurnIndex(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil))
				if response.Code != 200 {
					t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
				}
				var endpoint SessionTurnIndex
				if err := json.Unmarshal(response.Body.Bytes(), &endpoint); err != nil {
					t.Fatal(err)
				}
				if endpoint.SessionID != "s1" || !reflect.DeepEqual(endpoint.Items, c.Expected) {
					t.Fatalf("endpoint=%+v expected=%+v", endpoint, c.Expected)
				}
			}
			result := navigableTurnItems(c.Turns)
			if !reflect.DeepEqual(result, c.Expected) {
				t.Fatalf("result=%+v expected=%+v", result, c.Expected)
			}
		})
	}
}

func TestTurnIndexReadsUserSpeechWithoutToolResults(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	entries := `{"id":"user","kind":"message","loop_name":"root","message":{"role":"user","content":"__FILE__:user.txt"}}
{"id":"tool","parent_id":"user","kind":"message","loop_name":"root","message":{"role":"tool","content":"__FILE__:tool.txt"}}
`
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(entries), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tool-results", "user.txt"), []byte("user speech"), 0600); err != nil {
		t.Fatal(err)
	}
	// Invalid bytes prove that the metadata-only endpoint does not expand tools.
	if err := os.WriteFile(filepath.Join(root, "tool-results", "tool.txt"), []byte{255}, 0600); err != nil {
		t.Fatal(err)
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.TurnIndex(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil))
	if response.Code != 200 {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var result SessionTurnIndex
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || result.Items[0].EntryID != "user" || result.Items[0].Preview != "user speech" {
		t.Fatalf("result=%+v", result)
	}
}

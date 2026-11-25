package tools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestTextPageSharedPythonContract(t *testing.T) {
	raw, err := os.ReadFile("testdata/text_read_contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Path    string
		Offset, Limit int
		Page          execution.TextPage
		Result        struct {
			Output   string
			Metadata map[string]any
		}
	}
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			got := formatTextPage(c.Path, c.Page, c.Offset, c.Limit)
			metadataJSON, _ := json.Marshal(got.Metadata)
			var metadata map[string]any
			_ = json.Unmarshal(metadataJSON, &metadata)
			if got.Output != c.Result.Output || !reflect.DeepEqual(metadata, c.Result.Metadata) {
				t.Fatalf("output=%q metadata=%v; want %q %v", got.Output, metadata, c.Result.Output, c.Result.Metadata)
			}
		})
	}
}

type onlyTextReadEnvironment struct {
	fakeEnvironment
	reads         int
	offset, limit int
}

func (*onlyTextReadEnvironment) ReadFile(context.Context, string, int) ([]byte, error) {
	return nil, errors.New("binary transfer must not precede text pagination")
}
func (e *onlyTextReadEnvironment) ReadText(_ context.Context, path string, offset, limit int) (execution.TextPage, error) {
	e.reads++
	e.path = path
	e.offset = offset
	e.limit = limit
	return execution.TextPage{Content: "     4\trow", ContentChars: 10, TotalLines: 50000, Checksum: "whole-file-md5"}, e.fileErr
}
func TestPlainReadDispatchSkipsBinaryTransfer(t *testing.T) {
	for _, runtime := range []string{"sandbox", "daemon"} {
		t.Run(runtime, func(t *testing.T) {
			env := &onlyTextReadEnvironment{}
			d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/work"}}
			got := d.read(context.Background(), "page", map[string]any{"path": "large.csv", "offset": float64(4), "limit": float64(1)})
			if got.IsError || env.reads != 1 || env.path != "/work/large.csv" || env.offset != 3 || env.limit != 1 || !strings.Contains(got.Output, "[checksum: whole-file-md5]") {
				t.Fatalf("result=%+v env=%+v", got, env)
			}
		})
	}
}

func TestPlainReadPageReportsDisconnectedEnvironment(t *testing.T) {
	env := &onlyTextReadEnvironment{fakeEnvironment: fakeEnvironment{fileErr: execution.ErrDisconnected}}
	d := &Dispatcher{execution: env}
	got := d.readPlainPage(context.Background(), "large.csv", nil)
	if got.Interrupted || !got.IsError || got.Output != disconnectedMessage {
		t.Fatalf("read lost connection failure guidance: %+v", got)
	}
}

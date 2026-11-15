package server

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPARuleContextBudgetUsesActualStoredMaximum(t *testing.T) {
	root, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	app := filepath.Join(root, "apps", "personal-agent")
	cli := filepath.Join(app, "node_modules", "tsx", "dist", "cli.mjs")
	if _, err := os.Stat(cli); err != nil {
		t.Skip("PA Node dependencies are required for the cross-language contract")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required for the PA contract")
	}
	cmd := exec.Command(node, cli, "tests/rule-context-fixture.ts", t.TempDir())
	cmd.Dir = app
	output, err := cmd.Output()
	if err != nil {
		if failure, ok := err.(*exec.ExitError); ok {
			t.Fatalf("PA fixture: %s", failure.Stderr)
		}
		t.Fatal(err)
	}
	var cases []struct {
		Count       int               `json:"count"`
		Attachments []json.RawMessage `json:"context_attachments"`
	}
	if err = json.Unmarshal(output, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) != 5 {
		t.Fatalf("missing cases: %d", len(cases))
	}
	for _, item := range cases {
		raw, _ := json.Marshal(map[string]any{"context_attachments": item.Attachments})
		if _, err = normalizeSendOptions(raw); err != nil {
			t.Fatalf("%d saved rules: %v", item.Count, err)
		}
		t.Logf("%d complete rules plus defaults and memory accepted in %d contributions", item.Count, len(item.Attachments))
	}
}

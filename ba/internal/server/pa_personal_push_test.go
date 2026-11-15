package server

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestPAPersonalPushConversionBudget(t *testing.T) {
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
		t.Skip("Node is required for the PA personal push contract")
	}
	cmd := exec.Command(node, cli, "tests/personal-push-fixture.ts", t.TempDir())
	cmd.Dir = app
	output, err := cmd.Output()
	if err != nil {
		if failure, ok := err.(*exec.ExitError); ok {
			t.Fatalf("PA fixture: %s", failure.Stderr)
		}
		t.Fatal(err)
	}
	var cases []json.RawMessage
	if err = json.Unmarshal(output, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 2 {
		t.Fatalf("expected several budgeted pushes: %d", len(cases))
	}
	for index, options := range cases {
		if _, err = normalizeSendOptions(options); err != nil {
			t.Fatalf("HTTP-ACKed PA push %d rejected by BA: %v", index, err)
		}
	}
	t.Logf("all %d production ingress/frozen push projections accepted by BA", len(cases))
}

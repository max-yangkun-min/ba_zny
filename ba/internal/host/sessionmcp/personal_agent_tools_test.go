package sessionmcp

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestPersonalAgentManagementToolsRemainReachable(t *testing.T) {
	if os.Getenv("BLADE_PA_CYCLE_TEST") != "1" {
		t.Skip("run after PA workspace install with BLADE_PA_CYCLE_TEST=1")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	root, err := filepath.Abs("../../../..")
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "node", "--import", "tsx", "tests/management-tool-catalog.ts")
	command.Dir = filepath.Join(root, "apps/personal-agent")
	data, err := command.Output()
	if err != nil {
		t.Fatalf("PA tools: %v", err)
	}
	var roles map[string][]*mcp.Tool
	if err = json.Unmarshal(data, &roles); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT,disable_tools_json TEXT)`, `INSERT INTO users VALUES('alice','org')`, `INSERT INTO sessions VALUES('main','alice','[]','[]'),('goal','alice','[]','[]')`} {
		if _, err = db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	store := &Store{DB: db, Workspace: t.TempDir()}
	for role, tools := range roles {
		t.Run(role, func(t *testing.T) {
			directory := filepath.Join(store.Workspace, ".resource-meta", role)
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			names := make([]string, 0, len(tools))
			for _, tool := range tools {
				names = append(names, tool.Name)
			}
			sources, _ := json.Marshal([]map[string]any{{"id": "personal-assistant", "url": "http://pa.test/mcp", "include_tools": names, "exposure": "eager"}})
			catalog, _ := json.Marshal(map[string]any{"personal-assistant": map[string]any{"tools": tools}})
			for name, data := range map[string][]byte{"mcp-sources.json": sources, "mcp-tool-catalog.json": catalog} {
				if err := os.WriteFile(filepath.Join(directory, name), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			actual, err := store.SessionTools(ctx, Identity{"alice", role})
			if err != nil {
				t.Fatal(err)
			}
			reachable := map[string]bool{}
			for _, runtime := range actual.ToolNames {
				reachable[runtime] = true
			}
			for _, name := range names {
				if !reachable["mcp_personal-assistant:"+name] {
					t.Errorf("PA %s tool %s was omitted by BA materialization", role, name)
				}
			}
			t.Logf("PA %s: all %d management tools reached BA", role, len(tools))
		})
	}
}

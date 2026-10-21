package runner

import (
	"encoding/csv"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestDurableRecoveryMatchesLeanDecisionTable(t *testing.T) {
	raw, err := os.ReadFile("verification/recovery-cases.csv")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(string(raw))).ReadAll()
	if err != nil || len(rows) != 8 {
		t.Fatalf("invalid Lean table: %v", err)
	}
	for _, row := range rows {
		t.Run(strings.Join(row[:3], "-"), func(t *testing.T) {
			start, _ := sessions.RunStartEntry("run", json.RawMessage(`{"branch_tip":""}`))
			start.LogSeq = 1
			entries := []sessions.Entry{start, {ID: "call", Kind: "message", LoopName: "root", LogSeq: 2, Message: json.RawMessage(`{"role":"assistant","tool_calls":[{"id":"question","function":{"name":"AskUserQuestion","arguments":"{}"}}]}`)}}
			tip := "call"
			if row[2] == "true" {
				entries = append(entries, sessions.Entry{ID: "pause", ParentID: tip, Kind: "message", LoopName: "root", LogSeq: 3, Message: json.RawMessage(`{"role":"tool","tool_call_id":"question","_pause_tool_data":{"tool_call_id":"question"}}`)})
				tip = "pause"
			}
			if row[1] == "true" {
				entries = append(entries, sessions.Entry{Kind: "run_command", LogSeq: 4, Extra: map[string]json.RawMessage{"run_id": json.RawMessage(`"run"`)}})
			}
			if row[0] == "false" {
				end, _ := sessions.RunEndEntry("run", sessions.RunOutcome{Status: "completed"})
				end.LogSeq = 5
				entries = append(entries, end)
			}
			if got := RecoveryIntent(sessions.History{Entries: entries, ActiveBranch: tip}); string(got) != row[3] {
				t.Fatalf("implementation=%s Lean=%s", got, row[3])
			}
		})
	}
}

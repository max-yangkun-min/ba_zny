package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestConfigurationWakesOnlyIdleEconomicalSession(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "SQLite", true: "PostgreSQL"}[pg], func(t *testing.T) {
			for _, scenario := range []string{"idle", "empty", "default", "waiting", "pending"} {
				t.Run(scenario, func(t *testing.T) {
					c, writes := finalizationFixtureDB(t, pg)
					ctx := context.Background()
					for _, q := range []string{
						`UPDATE sessions SET user_id='alice'`,
						`ALTER TABLE sessions ADD COLUMN compaction_preference TEXT NOT NULL DEFAULT 'economical'`,
						`ALTER TABLE sessions ADD COLUMN replay_state TEXT`,
						`CREATE TABLE queued_chat_messages(session_id TEXT,status TEXT,execution_id TEXT,client_request_id TEXT)`,
					} {
						if _, err := c.DB.Exec(q); err != nil {
							t.Fatal(err)
						}
					}
					if err := writes.Queue.Init(ctx); err != nil {
						t.Fatal(err)
					}
					if scenario == "default" {
						if _, err := c.DB.Exec(`UPDATE sessions SET compaction_preference='default'`); err != nil {
							t.Fatal(err)
						}
					}
					writer, err := writes.Open(ctx, "s1")
					if err != nil {
						t.Fatal(err)
					}
					defer writer.Close()
					if scenario != "empty" {
						_, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: "prior-user",
							Message: json.RawMessage(`{"role":"user","content":"prior input"}`)})
						if err != nil {
							t.Fatal(err)
						}
					}
					if scenario == "waiting" {
						start, _ := sessions.RunStartEntry("prior", json.RawMessage(`{"start_reason":"user"}`))
						end, _ := sessions.RunEndEntry("prior", sessions.RunOutcome{Status: "waiting_for_input"})
						for _, entry := range []sessions.Entry{start, end} {
							if _, err := writer.Append(ctx, entry); err != nil {
								t.Fatal(err)
							}
						}
					}
					if scenario == "pending" {
						if _, err := c.DB.Exec(`INSERT INTO queued_chat_messages VALUES('s1','pending',NULL,'queued')`); err != nil {
							t.Fatal(err)
						}
					}
					raw := json.RawMessage(`{"version":"v1","compaction_preference":"economical"}`)
					if err := scheduleEconomicalCompaction(ctx, writes, c.DB, pg, "s1", raw, writer); err != nil {
						t.Fatal(err)
					}
					if err := writer.Close(); err != nil {
						t.Fatal(err)
					}
					claims, err := writes.Queue.ClaimNew(ctx, "idle-test", 1)
					if err != nil {
						t.Fatal(err)
					}
					if scenario != "idle" {
						if len(claims) != 0 {
							t.Fatalf("%s scheduled maintenance", scenario)
						}
						return
					}
					if len(claims) != 1 || !claims[0].Request.EconomicalCompaction || claims[0].Request.Input.StartReason != "manual-compaction" {
						t.Fatalf("maintenance=%+v", claims)
					}
					if claims[0].Request.ExpectedAdmissionLogSeq == nil {
						t.Fatal("maintenance lost existing admission boundary")
					}
				})
			}
		})
	}
}

func TestEconomicalHistoryReloadRetainsOnlySelectedMaintenance(t *testing.T) {
	for _, ended := range []bool{false, true} {
		t.Run(map[bool]string{false: "running", true: "interrupted"}[ended], func(t *testing.T) {
			a := sessions.Entry{Kind: "message", ID: "a", LogSeq: 1, LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"selected task"}`)}
			b := sessions.Entry{Kind: "message", ID: "b", LogSeq: 2, LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"other branch"}`)}
			start, err := sessions.RunStartEntry("maintenance", json.RawMessage(`{"start_reason":"manual-compaction","branch_tip":"a"}`))
			if err != nil {
				t.Fatal(err)
			}
			start.ParentID, start.LogSeq = "a", 3
			start.Extra["economical_compaction"] = json.RawMessage(`true`)
			entries := []sessions.Entry{a, b, start}
			if ended {
				end, err := sessions.RunEndEntry("maintenance", sessions.RunOutcome{Status: "interrupted", FinishReason: "runner_lost", CompactionRun: true})
				if err != nil {
					t.Fatal(err)
				}
				end.LogSeq = 4
				end.Extra["economical_compaction"] = json.RawMessage(`true`)
				entries = append(entries, end)
			}
			projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
			if err != nil {
				t.Fatal(err)
			}
			snapshot := snapshotFromEntries(entries)
			snapshot.ActiveBranch = "a"
			turns, err := projector.ProjectHistorySnapshot(context.Background(), snapshot, true)
			if err != nil {
				t.Fatal(err)
			}
			found := 0
			for _, turn := range turns {
				if turn.Kind == projections.KindCompaction {
					found++
					want := projections.StatusStreaming
					if ended {
						want = projections.StatusInterrupted
					}
					if turn.Status != want || turn.TurnID != "compaction:maintenance" {
						t.Fatalf("turn=%+v", turn)
					}
				}
			}
			if found != 1 {
				t.Fatalf("selected maintenance count=%d: %+v", found, turns)
			}
			snapshot.ActiveBranch = "b"
			turns, err = projector.ProjectHistorySnapshot(context.Background(), snapshot, true)
			if err != nil {
				t.Fatal(err)
			}
			for _, turn := range turns {
				if turn.Kind == projections.KindCompaction {
					t.Fatalf("abandoned branch maintenance leaked: %+v", turn)
				}
			}
		})
	}
}

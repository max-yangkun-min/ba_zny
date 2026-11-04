package server

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestRunnerQueueReceiptCommitsBeforeTerminalRelease(t *testing.T) {
	c, writes := finalizationFixture(t)
	ctx := context.Background()
	for _, query := range []string{
		`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER,paused BOOLEAN,pause_reason TEXT,updated_at TEXT)`,
		`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT,status TEXT,target_run_id TEXT,execution_id TEXT,version INTEGER,updated_at TEXT)`,
		`INSERT INTO session_message_queues VALUES('s1',0,FALSE,NULL,'')`,
		`INSERT INTO queued_chat_messages VALUES('accepted','s1','delivering','r1',NULL,1,''),('pending','s1','delivering','r1',NULL,1,'')`,
	} {
		if _, err := c.DB.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	c = WithRunnerQueueSettlement(c)
	writer, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"mode":"executing"}`))
	writer.Append(ctx, start)
	writer.Append(ctx, sessions.Entry{Kind: "message", ID: "msg", Message: json.RawMessage(`{"role":"user","content":"accepted"}`), Extra: map[string]json.RawMessage{"command_id": json.RawMessage(`"accepted"`), "run_id": json.RawMessage(`"r1"`)}})
	end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
	writer.Append(ctx, end)
	writer.Close()
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"accepted": "consumed", "pending": "pending"} {
		var got string
		if err := c.DB.QueryRow(`SELECT status FROM queued_chat_messages WHERE id=?`, id).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: %s %v", id, got, err)
		}
	}
	var revision int
	c.DB.QueryRow(`SELECT revision FROM session_message_queues WHERE session_id='s1'`).Scan(&revision)
	if err = c.Consume(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	var after int
	c.DB.QueryRow(`SELECT revision FROM session_message_queues WHERE session_id='s1'`).Scan(&after)
	if revision != after {
		t.Fatal("duplicate consumption changed queue revision")
	}
}

func TestRunnerQueueLateReceiptConsumesReleasedAndReclaimedItem(t *testing.T) {
	for _, status := range []string{"pending", "claimed"} {
		t.Run(status, func(t *testing.T) {
			c, writes := finalizationFixture(t)
			ctx := context.Background()
			for _, query := range []string{
				`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER,paused BOOLEAN,pause_reason TEXT,updated_at TEXT)`,
				`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT,status TEXT,target_run_id TEXT,execution_id TEXT,version INTEGER,updated_at TEXT)`,
				`INSERT INTO session_message_queues VALUES('s1',0,FALSE,NULL,'')`,
			} {
				if _, err := c.DB.Exec(query); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := c.DB.Exec(`INSERT INTO queued_chat_messages VALUES('Q','s1',?,NULL,NULL,1,'')`, status); err != nil {
				t.Fatal(err)
			}
			c = WithRunnerQueueSettlement(c)
			writer, err := writes.Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "queued-input", Message: json.RawMessage(`{"role":"user","content":"Q"}`), Extra: map[string]json.RawMessage{"command_id": json.RawMessage(`"Q"`)}}); err != nil {
				t.Fatal(err)
			}
			writer.Close()
			for range 2 {
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
			}
			var final string
			var revision, version int
			if err = c.DB.QueryRow(`SELECT status,version FROM queued_chat_messages WHERE id='Q'`).Scan(&final, &version); err != nil {
				t.Fatal(err)
			}
			if err = c.DB.QueryRow(`SELECT revision FROM session_message_queues WHERE session_id='s1'`).Scan(&revision); err != nil {
				t.Fatal(err)
			}
			if final != "consumed" || version != 2 || revision != 1 {
				t.Fatalf("receipt state=%s version=%d revision=%d", final, version, revision)
			}
		})
	}
}

func TestRunnerQueueFailurePausesOnlyActiveItems(t *testing.T) {
	for _, outcome := range []string{"failed", "interrupted"} {
		for _, status := range []string{"", "consumed", "pending", "delivering", "claimed"} {
			t.Run(outcome+"/"+status, func(t *testing.T) {
				c, writes := finalizationFixture(t)
				ctx := context.Background()
				for _, query := range []string{
					`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER,paused BOOLEAN,pause_reason TEXT,updated_at TEXT)`,
					`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT,status TEXT,target_run_id TEXT,execution_id TEXT,version INTEGER,updated_at TEXT)`,
					`INSERT INTO session_message_queues VALUES('s1',0,FALSE,NULL,'')`,
				} {
					if _, err := c.DB.Exec(query); err != nil {
						t.Fatal(err)
					}
				}
				if status != "" {
					if _, err := c.DB.Exec(`INSERT INTO queued_chat_messages VALUES('Q','s1',?,'r1',NULL,1,'')`, status); err != nil {
						t.Fatal(err)
					}
				}
				c = WithRunnerQueueSettlement(c)
				writer, err := writes.Open(ctx, "s1")
				if err != nil {
					t.Fatal(err)
				}
				start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"mode":"executing"}`))
				end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: outcome})
				if _, err = writer.Append(ctx, start); err != nil {
					t.Fatal(err)
				}
				if _, err = writer.Append(ctx, end); err != nil {
					t.Fatal(err)
				}
				writer.Close()
				if err = c.Consume(ctx, "s1"); err != nil {
					t.Fatal(err)
				}
				var paused bool
				if err = c.DB.QueryRow(`SELECT paused FROM session_message_queues WHERE session_id='s1'`).Scan(&paused); err != nil {
					t.Fatal(err)
				}
				if want := outcome == "failed" && status != "" && status != "consumed"; paused != want {
					t.Fatalf("paused=%v want=%v", paused, want)
				}
			})
		}
	}
}

// A supplement can be delivered without a target, or consumed after its queue
// entry has been released/reclaimed. The durable input owns the final receipt.
func TestRunnerQueueReceiptRecordsConsumingExecution(t *testing.T) {
	for _, pg := range []bool{false, true} {
		name := "sqlite"
		if pg {
			name = "postgres"
		}
		t.Run(name, func(t *testing.T) {
			for _, tc := range []struct{ name, status, target, execution string }{
				{"untargeted", "delivering", "", ""},
				{"targeted", "delivering", "r1", ""},
				{"released", "pending", "", ""},
				{"reclaimed", "claimed", "", "unused-attempt"},
			} {
				t.Run(tc.name, func(t *testing.T) {
					c, writes := finalizationFixtureDB(t, pg)
					ctx := context.Background()
					for _, query := range []string{
						`CREATE TABLE session_message_queues(session_id TEXT PRIMARY KEY,revision INTEGER,paused BOOLEAN,pause_reason TEXT,updated_at TEXT)`,
						`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT,status TEXT,target_run_id TEXT,execution_id TEXT,version INTEGER,updated_at TEXT)`,
						`CREATE TABLE prepared_chat_requests(session_id TEXT,client_request_id TEXT,item_id TEXT,payload TEXT)`,
						`INSERT INTO session_message_queues VALUES('s1',0,FALSE,NULL,'')`,
						`INSERT INTO prepared_chat_requests VALUES('s1','request','Q','{"options":{}}')`,
					} {
						if _, err := c.DB.Exec(query); err != nil {
							t.Fatal(err)
						}
					}
					query := "INSERT INTO queued_chat_messages VALUES('Q','s1'," + sqlBind(pg, 1) + ",NULLIF(" + sqlBind(pg, 2) + ",''),NULLIF(" + sqlBind(pg, 3) + ",''),1,'')"
					if _, err := c.DB.Exec(query, tc.status, tc.target, tc.execution); err != nil {
						t.Fatal(err)
					}
					c = WithRunnerQueueSettlement(c)
					writer, err := writes.Open(ctx, "s1")
					if err != nil {
						t.Fatal(err)
					}
					if _, err = writer.Append(ctx, sessions.Entry{Kind: "message", ID: "supplement", Message: json.RawMessage(`{"role":"user","content":"Q"}`), Extra: map[string]json.RawMessage{"command_id": json.RawMessage(`"Q"`), "run_id": json.RawMessage(`"r1"`)}}); err != nil {
						t.Fatal(err)
					}
					end, _ := sessions.RunEndEntry("r1", sessions.RunOutcome{Status: "completed"})
					if _, err = writer.Append(ctx, end); err != nil {
						t.Fatal(err)
					}
					if err = writer.Close(); err != nil {
						t.Fatal(err)
					}
					for range 2 {
						if err = c.Consume(ctx, "s1"); err != nil {
							t.Fatal(err)
						}
						receipt, err := (chatqueue.Store{DB: c.DB, Postgres: pg}).Prepared(ctx, "s1", "request")
						if err != nil {
							t.Fatal(err)
						}
						if receipt.Status != "accepted" || receipt.QueueStatus != "consumed" || receipt.ExecutionID == nil || *receipt.ExecutionID != "r1" {
							t.Fatalf("receipt=%+v", receipt)
						}
						var execution string
						var revision, version int
						if err = c.DB.QueryRow(`SELECT execution_id,version FROM queued_chat_messages WHERE id='Q'`).Scan(&execution, &version); err != nil {
							t.Fatal(err)
						}
						if err = c.DB.QueryRow(`SELECT revision FROM session_message_queues WHERE session_id='s1'`).Scan(&revision); err != nil {
							t.Fatal(err)
						}
						if execution != "r1" || version != 2 || revision != 1 {
							t.Fatalf("execution=%s version=%d revision=%d", execution, version, revision)
						}
					}
				})
			}
		})
	}
}

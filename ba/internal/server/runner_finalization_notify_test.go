package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func TestFinalizationNotifiesCommittedMetadataAndPreservesManualNames(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(map[bool]string{false: "generated-after-rollback", true: "manual-and-shared"}[manual], func(t *testing.T) {
			c, writes := finalizationFixture(t)
			c.DB.SetMaxOpenConns(1)
			if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN shared BOOLEAN NOT NULL DEFAULT FALSE`); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY,name TEXT)`); err != nil {
				t.Fatal(err)
			}
			if _, err := c.DB.Exec(`INSERT INTO agent_board_project VALUES(1,'')`); err != nil {
				t.Fatal(err)
			}
			expectedTitle, expectedProject := "", "自动项目"
			if manual {
				expectedTitle, expectedProject = "手动标题", "手动项目"
				if _, err := c.DB.Exec(`UPDATE sessions SET intent=?,shared=TRUE`, expectedTitle); err != nil {
					t.Fatal(err)
				}
				if _, err := c.DB.Exec(`UPDATE agent_board_project SET name=?`, expectedProject); err != nil {
					t.Fatal(err)
				}
			}
			appendFinalizationRun(t, c, "r1", true)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if err := c.Consume(ctx, "s1"); err != nil {
				t.Fatal(err)
			}
			f := NewRunnerFinalizer(c, writes, func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
				return consumer.FinalizationResult{Data: json.RawMessage(`{"title":"自动标题","project_id":1,"project_title":"自动项目"}`)}, nil
			})
			var rooms []string
			f.AfterCommit = runnerFinalizationNotifier(c, func(ctx context.Context, event, room string, payload any) error {
				var pending int
				if err := c.DB.QueryRowContext(ctx, `SELECT count(*) FROM session_pending_finalization`).Scan(&pending); err != nil {
					return err
				}
				if pending != 0 {
					t.Errorf("notified before commit: pending=%d", pending)
				}
				p := payload.(map[string]any)
				if event != "session:updated" || p["intent"] != expectedTitle || p["project_name"] != expectedProject {
					t.Errorf("notification=%s %#v", event, p)
				}
				rooms = append(rooms, room)
				return nil
			})
			if !manual {
				apply := f.ApplyTx
				f.ApplyTx = func(ctx context.Context, tx *sql.Tx, job consumer.Finalization, out consumer.FinalizationResult) error {
					if err := apply(ctx, tx, job, out); err != nil {
						return err
					}
					return errors.New("rollback")
				}
				if err := f.Process(ctx, "s1", "r1"); err == nil {
					t.Fatal("expected rollback")
				}
				if len(rooms) != 0 {
					t.Fatal("rolled back project metadata was broadcast")
				}
				f.ApplyTx = apply
			}
			if err := f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			expectedRooms := 2
			if manual {
				expectedRooms = 3
			}
			if len(rooms) != expectedRooms || rooms[0] != "s1" || rooms[1] != "s1:status" || (manual && rooms[2] != "s1:shared") {
				t.Fatalf("rooms=%v", rooms)
			}
			if err := f.Process(ctx, "s1", "r1"); err != nil {
				t.Fatal(err)
			}
			if len(rooms) != expectedRooms {
				t.Fatal("completed job notified twice")
			}
		})
	}
}

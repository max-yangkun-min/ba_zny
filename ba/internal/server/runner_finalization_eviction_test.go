package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
)

func seedEvictionMemories(t *testing.T, c consumer.Consumer, user *string) {
	t.Helper()
	b := func(n int) string { return sqlBind(c.Postgres, n) }
	now := time.Now().UTC()
	for i := 0; i < 100; i++ {
		created := now.Add(-time.Duration(i+1) * time.Hour).Format(time.RFC3339Nano)
		hits := 5
		if i == 0 {
			created = now.Add(-100 * 24 * time.Hour).Format(time.RFC3339Nano)
			hits = 0
		}
		// All scopes and both record types share one bucket, just as MemoryStore.
		kind, scope := "memory", "user"
		if i > 0 && i%2 == 0 {
			kind, scope = "skill_comment", "skill_comment"
		}
		_, err := c.DB.Exec(`INSERT INTO memories(content,user_id,created_at,hit_count,record_type,scope,owner,mem0_id) VALUES(`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`,`+b(5)+`,`+b(6)+`,`+b(7)+`,`+b(8)+`)`, fmt.Sprintf("old-%d", i), user, created, hits, kind, scope, "u", fmt.Sprintf("vector-%d", i))
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, row := range []struct {
		content  string
		user     any
		disabled bool
	}{{"disabled", user, true}, {"other-user", "other", false}, {"other-bucket", nil, false}} {
		if user == nil && row.content == "other-bucket" {
			row.user = ""
		}
		if _, err := c.DB.Exec(`INSERT INTO memories(content,user_id,created_at,disabled) VALUES(`+b(1)+`,`+b(2)+`,`+b(3)+`,`+b(4)+`)`, row.content, row.user, now.Add(-365*24*time.Hour).Format(time.RFC3339Nano), row.disabled); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRunnerFinalizationEvictsLikeMemoryStore(t *testing.T) {
	for _, pg := range []bool{false, true} {
		for _, nullUser := range []bool{false, true} {
			for _, action := range []string{"add", "legacy_add", "skill_comment", "replace"} {
				t.Run(fmt.Sprintf("pg=%v/null=%v/%s", pg, nullUser, action), func(t *testing.T) {
					f, _ := effectsFinalizerFixture(t, pg, "memory")
					user := "u"
					var uid *string = &user
					if nullUser {
						uid = nil
					}
					seedEvictionMemories(t, f.Consumer, uid)
					var lowID int64
					if err := f.DB.QueryRow(`SELECT id FROM memories WHERE content='old-0'`).Scan(&lowID); err != nil {
						t.Fatal(err)
					}
					op := memoryOperation{Action: action, Type: "experience", Content: "new", SourceSession: "s1", UserID: uid, Scope: "user", Owner: "u"}
					if action == "replace" {
						op.TargetMemoryID = &lowID
					}
					if action == "skill_comment" {
						skill := "skill"
						op.SkillName = &skill
					}
					data, _ := json.Marshal(finalizationData{MemoryOperations: []memoryOperation{op}})
					generated := 0
					f.Generate = func(context.Context, consumer.Finalization) (consumer.FinalizationResult, error) {
						generated++
						return consumer.FinalizationResult{Data: data}, nil
					}
					apply := f.ApplyTx
					failure := errors.New("rollback insert and eviction")
					f.ApplyTx = func(ctx context.Context, tx *sql.Tx, j consumer.Finalization, o consumer.FinalizationResult) error {
						if err := apply(ctx, tx, j, o); err != nil {
							return err
						}
						return failure
					}
					if err := f.Process(context.Background(), "s1", "r1"); !errors.Is(err, failure) {
						t.Fatal(err)
					}
					var count int
					if err := f.DB.QueryRow(`SELECT COUNT(*) FROM memories`).Scan(&count); err != nil || count != 103 {
						t.Fatalf("rollback count=%d err=%v", count, err)
					}
					f.ApplyTx = apply
					if err := f.Process(context.Background(), "s1", "r1"); err != nil {
						t.Fatal(err)
					}
					if err := f.Process(context.Background(), "s1", "r1"); err != nil {
						t.Fatal(err)
					}
					if err := f.DB.QueryRow(`SELECT COUNT(*) FROM memories`).Scan(&count); err != nil || count != 103 {
						t.Fatalf("after add count=%d want103 err=%v", count, err)
					}
					if err := f.DB.QueryRow(`SELECT COUNT(*) FROM memories WHERE content='old-0'`).Scan(&count); err != nil || count != 0 {
						t.Fatalf("lowest score retained count=%d err=%v", count, err)
					}
					if err := f.DB.QueryRow(`SELECT COUNT(*) FROM memories WHERE content IN ('disabled','other-user','other-bucket')`).Scan(&count); err != nil || count != 3 {
						t.Fatalf("bucket crossed count=%d err=%v", count, err)
					}
					if generated != 1 {
						t.Fatalf("regenerated on retry=%d", generated)
					}
					if action == "replace" {
						var payload string
						if err := f.DB.QueryRow(`SELECT payload FROM session_memory_index_pending`).Scan(&payload); err != nil {
							t.Fatal(err)
						}
						var op map[string]any
						if err := json.Unmarshal([]byte(payload), &op); err != nil {
							t.Fatal(err)
						}
						if op["target_mem0_id"] != "vector-0" {
							t.Fatalf("eviction lost replacement vector cleanup: %s", payload)
						}
					}
				})
			}
		}
	}
}

func TestRunnerMemoryScoreMatchesPythonFixture(t *testing.T) {
	data, err := os.ReadFile("../runner/testdata/memory_eviction.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Limit int
		Now   string
		Cases []struct {
			Name    string
			Hits    *int64  `json:"hit_count"`
			Last    *string `json:"last_hit_at"`
			Created string  `json:"created_at"`
			Score   float64
		}
	}
	if err = json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Limit != finalizationMemoryLimit {
		t.Fatalf("limit=%d", finalizationMemoryLimit)
	}
	now, err := time.Parse(time.RFC3339Nano, fixture.Now)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			var hits int64
			var last sql.NullString
			if tc.Hits != nil {
				hits = *tc.Hits
			}
			if tc.Last != nil {
				last = sql.NullString{String: *tc.Last, Valid: true}
			}
			got, err := finalizationMemoryScore(hits, last, tc.Created, now)
			if err != nil || math.Abs(got-tc.Score) > 1e-12 {
				t.Fatalf("score=%v want=%v err=%v", got, tc.Score, err)
			}
		})
	}
}

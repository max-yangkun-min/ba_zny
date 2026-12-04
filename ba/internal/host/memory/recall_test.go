package memory

import (
	"context"
	"database/sql"
	"flag"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/db"
)

func TestRecallVisibilityAndRanking(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	_, err = database.Exec(`
CREATE TABLE memories(id INTEGER PRIMARY KEY, type TEXT, content TEXT, topic TEXT, skill_name TEXT,
    created_at TEXT, record_type TEXT, scope TEXT, owner TEXT, user_id TEXT, disabled BOOLEAN);
CREATE TABLE memory_user_overrides(memory_id INTEGER, user_id TEXT, disabled BOOLEAN, UNIQUE(memory_id, user_id));
INSERT INTO memories VALUES
    (1,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','user','alice','alice',FALSE),
    (2,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','user','alice','bob',FALSE),
    (3,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','finance','bob',FALSE),
    (4,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','finance','bob',TRUE),
    (5,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','finance',NULL,FALSE),
    (6,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','finance','bob',FALSE),
    (7,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','finance','alice',FALSE),
    (8,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','user','',NULL,FALSE),
    (9,'feedback','当问早餐搭配时，不要引用 PRD 模板。','早餐搭配',NULL,'a','memory','user','alice','alice',FALSE),
    (10,'feedback','使用 PRD 审核文档','PRD',NULL,'a','memory','user','alice','alice',FALSE),
    (11,'feedback','使用 PRD 审核文档','文档',NULL,'a','memory','user','alice','alice',FALSE),
    (12,'feedback','财务月报 对账 风险','财务月报',NULL,'a','memory','biz_role','other','alice',FALSE);
INSERT INTO memory_user_overrides VALUES (3,'alice',FALSE),(4,'alice',FALSE),(7,'alice',TRUE);`)
	if err != nil {
		t.Fatal(err)
	}
	store := NewStore(database, false)
	assertIDs := func(user, query, role string, want []int64) {
		t.Helper()
		result, err := store.Recall(t.Context(), user, query, role, 0.3)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(result.HitIDs, want) {
			t.Fatalf("user=%s query=%s ids=%v want=%v", user, query, result.HitIDs, want)
		}
	}
	assertIDs("alice", "财务月报 对账 风险", "finance", []int64{1, 3, 5})
	assertIDs("", "财务月报 对账 风险", "", []int64{8})
	assertIDs("alice", "pRd", "", []int64{10})
	assertIDs("alice", "早餐搭配", "", []int64{9})
	// Changes through either writing language immediately invalidate the terms.
	if _, err := database.Exec("UPDATE memories SET topic='模板' WHERE id=10"); err != nil {
		t.Fatal(err)
	}
	assertIDs("alice", "PRD", "", nil)
	if _, err := database.Exec("UPDATE memories SET content='部署 Redis 实例', topic='Redis' WHERE id=10"); err != nil {
		t.Fatal(err)
	}
	assertIDs("alice", "redis", "", []int64{10})
}

var measurementDB = flag.String("issue4885-memory-db", "", "dedicated seeded SQLite file or PostgreSQL URL")

func TestRecallMeasurements(t *testing.T) {
	if *measurementDB == "" {
		t.Skip("provide the fixture seeded by scripts/benchmark_issue_4885.py")
	}
	postgres := strings.HasPrefix(*measurementDB, "postgres")
	driver, dsn := "pgx", *measurementDB
	if !postgres {
		driver = "sqlite"
		var err error
		dsn, err = db.SQLiteDSN(dsn)
		if err != nil {
			t.Fatal(err)
		}
	}
	database, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	// Same connection ceiling as the Python business engine.
	database.SetMaxOpenConns(3)
	const count = 160
	const query = "财务月报 对账 风险"
	const role = "benchmark/finance"
	call := func(store *Store, index int) error {
		result, err := store.Recall(context.Background(), fmt.Sprintf("bench-%d", index%8), query, role, 0.3)
		if err != nil {
			return err
		}
		if len(result.HitIDs) != 12 {
			return fmt.Errorf("result count=%d", len(result.HitIDs))
		}
		return nil
	}

	store := NewStore(database, postgres)
	started := time.Now()
	if err := call(store, 0); err != nil {
		t.Fatal(err)
	}
	t.Logf("cold dictionary+query=%v documents=%d", time.Since(started), len(store.cache))
	for _, workers := range []int{1, 8} {
		for _, warm := range []bool{false, true} {
			store = NewStore(database, postgres)
			for i := 0; warm && i < 8; i++ {
				if err := call(store, i); err != nil {
					t.Fatal(err)
				}
			}
			before := len(store.cache)
			var group sync.WaitGroup
			var samples [count]float64
			started := time.Now()
			for worker := 0; worker < workers; worker++ {
				group.Go(func() {
					for i := worker; i < count; i += workers {
						tick := time.Now()
						if err := call(store, i); err != nil {
							t.Error(err)
							return
						}
						samples[i] = float64(time.Since(tick)) / float64(time.Millisecond)
					}
				})
			}
			group.Wait()
			elapsed := time.Since(started)
			slices.Sort(samples[:])
			t.Logf("db=%s workers=%d warm=%v qps=%.2f p50=%.3f p95=%.3f p99=%.3f new_documents=%d SQL=1/op",
				driver, workers, warm, count/elapsed.Seconds(), samples[80], samples[152], samples[158], len(store.cache)-before)
		}
	}
	if postgres {
		rows, err := database.Query("EXPLAIN "+store.query, "bench-0", role)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			t.Log(line)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
	}
}

func BenchmarkRecallRanking(b *testing.B) {
	query, err := tokenize("财务月报 对账 风险")
	if err != nil {
		b.Fatal(err)
	}
	var ranges [2][]candidate
	for scope := range ranges {
		for i := 0; i < 48; i++ {
			topic := "报表审批 采购"
			if i%4 == 0 {
				topic = "财务月报 对账 风险"
			}
			ranges[scope] = append(ranges[scope], candidate{
				id:      int64(scope*48 + i),
				content: fmt.Sprintf("%s 采购流程 检查归档 项目编号 %d", topic, i),
				topic:   sql.NullString{String: topic, Valid: true},
			})
		}
	}
	for _, name := range []string{"cold_documents", "warm_documents"} {
		b.Run(name, func(b *testing.B) {
			store := NewStore(nil, false)
			if name == "warm_documents" {
				for _, rows := range ranges {
					store.rank(query, rows, 0.3)
				}
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if name == "cold_documents" {
					store = NewStore(nil, false)
				}
				for _, rows := range ranges {
					store.rank(query, rows, 0.3)
				}
			}
		})
	}
}

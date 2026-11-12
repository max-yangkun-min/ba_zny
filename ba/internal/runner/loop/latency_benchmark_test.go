package loop

import (
	"context"
	"flag"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
)

var childBenchmarkFile = flag.String("child-bench-file", "", "manual large history for startup profiling")

func BenchmarkStartupHistory(b *testing.B) {
	if *childBenchmarkFile == "" {
		b.Skip("pass -child-bench-file")
	}
	entries, err := sessions.Read(*childBenchmarkFile)
	if err != nil {
		b.Fatal(err)
	}
	history := sessions.HistoryFromEntries(entries)
	b.Run("pending_child", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			pendingChild(history)
		}
	})
	b.Run("context_projection", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := contextprojection.Project(nil, history); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("evidence", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			withEvidenceCounter(context.Background(), entries)
		}
	})
}

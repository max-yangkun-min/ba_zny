package sessions

import (
	"context"
	"flag"
	"os"
	"path/filepath"
	"testing"
)

var historyBenchmarkFile = flag.String("history-bench-file", "", "large session.jsonl for manual writer profiling")

func BenchmarkLargeHistory(b *testing.B) {
	if *historyBenchmarkFile == "" {
		b.Skip("pass -history-bench-file")
	}
	data, err := os.ReadFile(*historyBenchmarkFile)
	if err != nil {
		b.Fatal(err)
	}
	workspace := b.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), data, 0600); err != nil {
		b.Fatal(err)
	}
	b.Run("guard", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			guard, err := TryHistoryGuard(workspace, "s1")
			if err != nil {
				b.Fatal(err)
			}
			guard.Close()
		}
	})
	b.Run("metadata_read", func(b *testing.B) {
		b.ReportAllocs()
		b.SetBytes(int64(len(data)))
		for i := 0; i < b.N; i++ {
			if _, err := ReadRootMetadataAt(workspace, "s1"); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("open_parse", func(b *testing.B) {
		b.ReportAllocs()
		b.SetBytes(int64(len(data)))
		for i := 0; i < b.N; i++ {
			w, err := OpenWriter(workspace, "s1", nil)
			if err != nil {
				b.Fatal(err)
			}
			w.Close()
		}
	})
	writer, err := OpenWriter(workspace, "s1", nil)
	if err != nil {
		b.Fatal(err)
	}
	defer writer.Close()
	entries, err := writer.Entries()
	if err != nil {
		b.Fatal(err)
	}
	b.Run("clone", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_ = CloneEntries(entries)
		}
	})
	b.Run("append_sync", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if _, err := writer.AppendBatch(context.Background(), []Entry{{Kind: "context"}, {Kind: "message"}}); err != nil {
				b.Fatal(err)
			}
		}
	})
}

package sessions

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func BenchmarkLargeDetailEvidence(b *testing.B) {
	const id = "bench"
	const size = 150 << 20
	source := filepath.Join(b.TempDir(), "shared-fixture.jsonl")
	f, err := os.Create(source)
	if err != nil {
		b.Fatal(err)
	}
	n, err := f.WriteString("{\"kind\":\"session_header\",\"id\":\"bench\"}\n")
	if err != nil {
		b.Fatal(err)
	}
	payload := strings.Repeat("a", 64<<10)
	last := id
	for i := 0; n < size-len(payload)-512; i++ {
		next := fmt.Sprintf("m%d", i)
		count, err := fmt.Fprintf(f, "{\"kind\":\"message\",\"id\":%q,\"parent_id\":%q,\"message\":{\"role\":\"user\",\"content\":%q},\"client_request_id\":%q,\"input_run_id\":\"run\"}\n", next, last, payload, next)
		if err != nil {
			b.Fatal(err)
		}
		n += count
		last = next
	}
	tail := fmt.Sprintf("{\"kind\":\"plan_update\",\"id\":\"plan\",\"parent_id\":%q,\"data\":{\"plan_id\":\"p\"}}", last)
	if _, err := f.WriteString(tail + strings.Repeat(" ", size-n-len(tail)-1) + "\n"); err != nil {
		b.Fatal(err)
	}
	if err := f.Close(); err != nil {
		b.Fatal(err)
	}
	setup := func(b *testing.B) string {
		b.Helper()
		workspace := b.TempDir()
		dir := filepath.Join(workspace, id, ".blade", "history")
		for _, p := range []string{dir, filepath.Join(workspace, id, "workspace")} {
			if err := os.MkdirAll(p, 0700); err != nil {
				b.Fatal(err)
			}
		}
		if err := os.Link(source, filepath.Join(dir, "session.jsonl")); err != nil {
			b.Fatal(err)
		}
		return workspace
	}
	readers := []struct {
		name string
		read func(context.Context, string) error
	}{
		{"detail", func(ctx context.Context, workspace string) error {
			_, _, err := ReadSessionActivePlanAt(ctx, workspace, id)
			return err
		}},
		{"evidence", func(ctx context.Context, workspace string) error {
			_, err := ReadRequestEvidenceContextAt(ctx, workspace, id, "m0")
			return err
		}},
	}
	for _, reader := range readers {
		for _, mode := range []string{"cold", "hot", "parallel8"} {
			b.Run(reader.name+"/"+mode, func(b *testing.B) {
				b.ReportAllocs()
				var workspace string
				if mode == "hot" {
					workspace = setup(b)
					if err := reader.read(b.Context(), workspace); err != nil {
						b.Fatal(err)
					}
				}
				for b.Loop() {
					if mode != "hot" {
						b.StopTimer()
						workspace = setup(b)
						b.StartTimer()
					}
					if mode != "parallel8" {
						if err := reader.read(b.Context(), workspace); err != nil {
							b.Fatal(err)
						}
						continue
					}
					var wave sync.WaitGroup
					for range 8 {
						wave.Go(func() {
							if err := reader.read(b.Context(), workspace); err != nil {
								b.Error(err)
							}
						})
					}
					wave.Wait()
				}
			})
		}
	}
}

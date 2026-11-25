package pack

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func BenchmarkProfileWithLibrary(b *testing.B) {
	for _, scenario := range []string{"empty-library", "inactive-5MiB", "active-5MiB"} {
		b.Run(scenario, func(b *testing.B) {
			s := styleStore(b, false)
			ctx := context.Background()
			if scenario != "empty-library" {
				files := map[string]string{}
				image := strings.Repeat("a", 1<<20)
				for i := range 5 {
					files[fmt.Sprintf("assets/%d.txt", i)] = image
				}
				if err := s.SavePlatform(ctx, "style", []byte(`{"name":"large","kind":"style","version":"1","title":"大风格"}`), files); err != nil {
					b.Fatal(err)
				}
				if scenario == "inactive-5MiB" {
					if err := s.PatchUnit(ctx, "0", map[string]json.RawMessage{"styles": json.RawMessage(`{"unavailable":["large"]}`)}); err != nil {
						b.Fatal(err)
					}
				} else if _, err := s.SelectStyle(ctx, "alice", "large"); err != nil {
					b.Fatal(err)
				}
			}
			if _, err := s.Profile(ctx, "alice"); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for range b.N {
				if _, err := s.Profile(ctx, "alice"); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

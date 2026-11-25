package pack

import (
	"fmt"
	"maps"
	"testing"
)

func TestSessionPacksBatchesAndScopesOwnership(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(map[bool]string{false: "sqlite", true: "postgres"}[pg], func(t *testing.T) {
			store := styleStore(t, pg)
			if _, err := store.DB.Exec(`CREATE TABLE pack_route(user_id TEXT, pack TEXT, session_id TEXT, ready BOOLEAN);
				INSERT INTO pack_route VALUES
					('member','first','s-0',TRUE),('member','first','s-0',TRUE),
					('member','last','s-500',TRUE),('member','pending','s-1',FALSE),
					('other','other-pack','s-2',TRUE),('member','one','s-3',TRUE),('member','two','s-3',TRUE)`); err != nil {
				t.Fatal(err)
			}
			ids := make([]string, 501)
			for i := range ids {
				ids[i] = fmt.Sprintf("s-%d", i)
			}
			got, err := store.SessionPacks(t.Context(), "member", ids)
			want := map[string]string{"s-0": "first", "s-500": "last"}
			if err != nil || !maps.Equal(got, want) {
				t.Fatalf("pack ownership: got %v, want %v, err %v", got, want, err)
			}
		})
	}
}

package packevents

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

func TestCaseDeskFixtureRoutesAndDeduplicates(t *testing.T) {
	root := "../../../tests/fixtures/packs/case-desk-lite"
	raw, files, err := pack.ImportDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, queue := fixture(t, pg, 50, 6)
			ctx := context.Background()
			profile, err := ps.SaveFixture(ctx, "u", raw, files)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for i, component := range profile.Regions["nav"] {
				found = found || component.ID == "case-desk-lite.board"
				if component.ID == "case-desk-lite.board" && (i == 0 || profile.Regions["nav"][i-1].ID != "nav.connectors") {
					t.Fatal("fixture did not use a real navigation anchor")
				}
			}
			if !found {
				t.Fatal("fixture page missing from profile")
			}
			created := 0
			create := func(ctx context.Context, user, sid, title string) error {
				created++
				if title != "1234 案件" {
					t.Fatal(title)
				}
				_, err := s.DB.ExecContext(ctx, s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), sid, user)
				return err
			}
			var first Event
			var sid string
			for _, key := range []string{"court-one", "court-one", "court-two"} {
				e, err := s.Admit(ctx, "u", "case-desk-lite", key, "mail", json.RawMessage(`{"subject":"法院传票，案号 1234","body":"开庭日期为2026-12-18。"}`))
				if err != nil {
					t.Fatal(err)
				}
				if first.ID == "" {
					first = e
				} else if key == first.Key && first.ID != e.ID {
					t.Fatal("duplicate fixture event")
				}
				e = mustPlan(t, s, e, nil)
				if err = s.Deliver(ctx, e, queue, create, nil, nil); err != nil {
					t.Fatal(err)
				}
				deliveries, err := s.Deliveries(ctx, e)
				if err != nil || len(deliveries) != 1 || !strings.Contains(deliveries[0].Message, "2026-12-18") {
					t.Fatal(deliveries, err)
				}
				// Socket subscriptions use this existing session ID contract.
				if !regexp.MustCompile(`^[a-z0-9-]{8,64}$`).MatchString(deliveries[0].Session) {
					t.Fatal("pack session cannot enter the existing Socket subscription path", deliveries[0].Session)
				}
				if sid == "" {
					sid = deliveries[0].Session
				} else if sid != deliveries[0].Session {
					t.Fatal("same case changed session")
				}
			}
			var count int
			if err := s.DB.QueryRow(`SELECT COUNT(*) FROM queued_chat_messages`).Scan(&count); err != nil || count != 2 || created != 1 {
				t.Fatal(count, created, err)
			}
			if got, err := s.SessionByTag(ctx, "u", "case-desk-lite", "case:1234"); err != nil || got != sid {
				t.Fatal(got, err)
			}
			nonmatch, err := s.Admit(ctx, "u", "case-desk-lite", "unrelated", "mail", json.RawMessage(`{"text":"普通会议，案号 9999"}`))
			if err != nil {
				t.Fatal(err)
			}
			if got := mustPlan(t, s, nonmatch, nil); got.Status != "skipped" {
				t.Fatal(got)
			}
			if _, err = ps.EnableFixture(ctx, "u", "case-desk-lite", false); err != nil {
				t.Fatal(err)
			}
			if _, err = s.Admit(ctx, "u", "case-desk-lite", "disabled", "mail", json.RawMessage(`{}`)); err == nil {
				t.Fatal("disabled fixture admitted event")
			}
		})
	}
}

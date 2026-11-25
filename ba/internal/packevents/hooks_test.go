package packevents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

func openCaseDesk(t *testing.T, ctx context.Context, ps *pack.Store) {
	t.Helper()
	raw, files, err := pack.ImportDirectory("../pack/testdata/case-desk")
	if err != nil {
		t.Fatal(err)
	}
	if err = ps.SavePlatform(ctx, "miniapp", raw, files); err != nil {
		t.Fatal(err)
	}
	if err = ps.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"case-desk","open":true}]}`), nil); err != nil {
		t.Fatal(err)
	}
}

func TestHookKeyRotationIsolationAndSharedAdmission(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, _ := fixture(t, pg, 50, 6)
			ctx := context.Background()
			openCaseDesk(t, ctx, ps)
			key, err := s.RotateHookKey(ctx, "u", "case-desk")
			if err != nil {
				t.Fatal(err)
			}
			payload := json.RawMessage(`{"subject":"法院传票 案号 SIM-1","user_id":"victim"}`)
			e, err := s.AdmitHook(ctx, "case-desk", key, "one", "mail", payload)
			if err != nil || e.User != "u" {
				t.Fatal(e, err)
			}
			again, err := s.Admit(ctx, "u", "case-desk", "one", "mail", payload)
			if err != nil || again.ID != e.ID {
				t.Fatal(again, err)
			}
			for _, bad := range []string{"", "incorrect"} {
				if _, err = s.AdmitHook(ctx, "case-desk", bad, "bad", "mail", payload); !errors.Is(err, ErrHookUnauthorized) {
					t.Fatal(err)
				}
			}
			next, err := s.RotateHookKey(ctx, "u", "case-desk")
			if err != nil || next == key {
				t.Fatal(err)
			}
			if _, err = s.AdmitHook(ctx, "case-desk", key, "old", "mail", payload); !errors.Is(err, ErrHookUnauthorized) {
				t.Fatal(err)
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", true); err != nil {
				t.Fatal(err)
			}
			if _, err = s.AdmitHook(ctx, "case-desk", next, "inactive", "mail", payload); !errors.Is(err, ErrHookUnauthorized) {
				t.Fatal(err)
			}
			if _, err = ps.SetMiniappHidden(ctx, "u", "case-desk", false); err != nil {
				t.Fatal(err)
			}
			got, err := s.Get(ctx, "u", "case-desk", e.ID)
			if err != nil || got.ID != e.ID {
				t.Fatal(got, err)
			}
			var stored string
			if err = s.DB.QueryRow(`SELECT key_hash FROM pack_hook_key`).Scan(&stored); err != nil || stored == next || len(stored) != 64 {
				t.Fatal("key storage", err)
			}
			var count int
			if err = s.DB.QueryRow(`SELECT count(*) FROM pack_event WHERE pack='case-desk'`).Scan(&count); err != nil || count != 1 {
				t.Fatal(count, err)
			}
		})
	}
}

func TestHookRateLimitAcrossConcurrentCallers(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, _ := fixture(t, pg, 50, 6)
			ctx := context.Background()
			openCaseDesk(t, ctx, ps)
			key, err := s.RotateHookKey(ctx, "u", "case-desk")
			if err != nil {
				t.Fatal(err)
			}
			var wg sync.WaitGroup
			results := make(chan error, HookRequestsPerMinute+10)
			for i := range HookRequestsPerMinute + 10 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_, err := s.admitHookAtMinute(ctx, "case-desk", key, fmt.Sprint(i), "mail", json.RawMessage(`{}`), 1000)
					results <- err
				}()
			}
			wg.Wait()
			close(results)
			accepted, limited := 0, 0
			for err := range results {
				if err == nil {
					accepted++
				} else if errors.Is(err, ErrHookRateLimited) {
					limited++
				} else {
					t.Fatal(err)
				}
			}
			if accepted != HookRequestsPerMinute || limited != 10 {
				t.Fatal(accepted, limited)
			}
			if _, err = s.DB.Exec(`UPDATE pack_hook_key SET minute=0`); err != nil {
				t.Fatal(err)
			}
			if _, err = s.AdmitHook(ctx, "case-desk", key, "new-minute", "mail", json.RawMessage(`{}`)); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestCaseDeskFixtureUsesExistingRoutesLimitsAndProvenance(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprint(pg), func(t *testing.T) {
			s, ps, queue := fixture(t, pg, 50, 6)
			ctx := context.Background()
			openCaseDesk(t, ctx, ps)
			profile, err := ps.Profile(ctx, "u")
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, c := range profile.Regions["nav"] {
				if c.ID == "case-desk.board" {
					found = true
				}
			}
			if !found || len(profile.Warnings) != 0 {
				t.Fatal("case desk navigation unavailable", profile.Warnings)
			}
			created := 0
			create := func(ctx context.Context, user, sid, title string) error {
				created++
				_, err := s.DB.ExecContext(ctx, s.Bind(`INSERT INTO sessions(id,user_id) VALUES(?,?)`), sid, user)
				return err
			}
			key, err := s.RotateHookKey(ctx, "u", "case-desk")
			if err != nil {
				t.Fatal(err)
			}
			var sid, eventID string
			for _, dedupe := range []string{"first", "first", "follow-up"} {
				e, err := s.AdmitHook(ctx, "case-desk", key, dedupe, "mail", json.RawMessage(`{"subject":"法院传票 案号 模拟-001","simulated":true}`))
				if err != nil {
					t.Fatal(err)
				}
				e = mustPlan(t, s, e, nil)
				if err = s.Deliver(ctx, e, queue, create, nil, nil); err != nil {
					t.Fatal(err)
				}
				ds, err := s.Deliveries(ctx, e)
				if err != nil || len(ds) != 1 {
					t.Fatal(ds, err)
				}
				if sid == "" {
					sid = ds[0].Session
					eventID = e.ID
				} else if sid != ds[0].Session {
					t.Fatal("same case changed conversation")
				}
				if dedupe == "first" && eventID != e.ID {
					t.Fatal("duplicate admitted")
				}
				if !strings.Contains(ds[0].Message, "simulated: true") || ds[0].Source.Title != "案件台" || ds[0].Source.EventID != e.ID {
					t.Fatal(ds[0])
				}
			}
			if created != 1 {
				t.Fatal(created)
			}
			if _, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_daily_limit SET wakeups=50 WHERE user_id=? AND pack=?`), "u", "case-desk"); err != nil {
				t.Fatal(err)
			}
			e, err := s.AdmitHook(ctx, "case-desk", key, "over-limit", "mail", json.RawMessage(`{"subject":"法院传票 案号 模拟-002"}`))
			if err != nil {
				t.Fatal(err)
			}
			if e = mustPlan(t, s, e, nil); e.Status != "skipped" || !strings.Contains(e.Reason, "每日") {
				t.Fatal(e)
			}
		})
	}
}

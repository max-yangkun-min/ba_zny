package sessionconsole

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
	"strings"
	"testing"
	"time"
)

func TestSandboxInventoryIndependentOfSessionsAndRedacted(t *testing.T) {
	now := time.Now().UTC()
	cpu := 2.0
	mem := uint64(1024)
	s := &Service{node: "n", resourceAt: now, sandboxOwners: map[string]sandboxOwner{"u": {Username: "private-login", Name: "private-name"}}}
	for i, state := range []string{"running", "exited", "paused", "created"} {
		id := []string{"run", "sleep", "pause", "new"}[i]
		s.containers = append(s.containers, sandboxmetrics.Container{ID: "docker-" + id, UserID: "u", Persistent: true, Sample: sandboxmetrics.Sample{ID: id, State: state, SampledAt: now, CPU: &cpu, Memory: &mem}})
	}
	// No session snapshot: dormant users and sandboxes must still be present.
	v := s.SandboxView(Options{AllUsers: true, Size: 2, Page: 1})
	if v.Total != 4 || v.Running != 1 || v.Sleeping != 2 || v.Other != 1 || v.CPU != 2 || v.Memory != 1024 || len(v.Items) != 2 || v.Items[0].Key != "run" {
		t.Fatalf("bad inventory: %+v", v)
	}
	for _, it := range s.SandboxView(Options{AllUsers: true, Size: 24}).Items {
		if it.Resource.State != "running" && (it.Resource.Memory != nil || it.Resource.CPU != nil) {
			t.Fatal("sleeping resources presented as live")
		}
	}
	if s.SandboxView(Options{User: "other"}).Total != 0 || s.SandboxView(Options{AllUsers: true, State: "sleeping"}).Total != 2 || s.SandboxView(Options{AllUsers: true, Query: "private-name"}).Total != 4 {
		t.Fatal("filter mismatch")
	}
	anonymous := s.SandboxView(Options{AllUsers: true, Presentation: true, Size: 24})
	raw, _ := json.Marshal(anonymous)
	for _, secret := range []string{"docker-", "private-login", "private-name", `"user_id"`} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("anonymous leak: %s", raw)
		}
	}
	if s.containers[0].ID != "docker-run" {
		t.Fatal("redaction mutated source")
	}
	users := s.Users()
	if len(users) != 1 || users[0]["display_name"] != "private-name" {
		t.Fatal("sandbox-only owner missing")
	}
	s.resourcesError = true
	stale := s.SandboxView(Options{AllUsers: true})
	if stale.CPUSamples != 0 || stale.MemorySamples != 0 || stale.Status != "resources_unavailable" {
		t.Fatal("failed samples included in totals")
	}
	s.resourcesError = false
	s.resourceAt = now.Add(-time.Minute)
	if s.SandboxView(Options{AllUsers: true}).CPUSamples != 0 {
		t.Fatal("old inventory included in current totals")
	}
	s.resourceAt = now
	s.containers[0].Sample.State = "exited"
	if s.SandboxView(Options{AllUsers: true}).Running != 0 {
		t.Fatal("stopped sandbox remains running")
	}
	s.containers[0].Sample.State = "running"
	if s.SandboxView(Options{AllUsers: true}).CPUSamples != 1 {
		t.Fatal("resumed sample missing")
	}
}

func TestSandboxNamesReadOwnersWithoutSessions(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.Exec(`CREATE TABLE users(id TEXT,username TEXT,display_name TEXT)`)
	db.Exec(`INSERT INTO users VALUES('u','login','name')`)
	s := &Service{database: db}
	names := s.sandboxNames(context.Background(), []sandboxmetrics.Container{{UserID: "u"}, {UserID: "u"}, {UserID: "missing"}})
	if len(names) != 1 || names["u"].Name != "name" {
		t.Fatalf("wrong owners: %+v", names)
	}
}

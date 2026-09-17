package sessionconsole

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
)

type sandboxOwner struct{ Username, Name string }
type Sandbox struct {
	Key         string                `json:"key"`
	ID          string                `json:"id,omitempty"`
	UserID      string                `json:"user_id,omitempty"`
	Username    string                `json:"username,omitempty"`
	DisplayName string                `json:"display_name,omitempty"`
	Persistent  bool                  `json:"persistent"`
	Resource    sandboxmetrics.Sample `json:"resource"`
}
type SandboxSnapshot struct {
	Node          string    `json:"node_id"`
	Sampled       time.Time `json:"sampled_at"`
	Status        string    `json:"status"`
	Items         []Sandbox `json:"items"`
	Total         int       `json:"total"`
	Running       int       `json:"running"`
	Sleeping      int       `json:"sleeping"`
	Other         int       `json:"other"`
	CPU           float64   `json:"cpu_cores"`
	Memory        uint64    `json:"memory_bytes"`
	CPUSamples    int       `json:"cpu_samples"`
	MemorySamples int       `json:"memory_samples"`
	Page          int       `json:"page"`
	Size          int       `json:"page_size"`
}

// Owner lookup runs once per collection, never once per viewer or container.
// Labels remain the ownership source even when the user no longer exists.
func (s *Service) sandboxNames(ctx context.Context, containers []sandboxmetrics.Container) map[string]sandboxOwner {
	names := map[string]sandboxOwner{}
	ids := []string{}
	seen := map[string]bool{}
	for _, c := range containers {
		if c.UserID != "" && !seen[c.UserID] {
			seen[c.UserID] = true
			ids = append(ids, c.UserID)
		}
	}
	for start := 0; start < len(ids); start += 200 {
		part := ids[start:min(start+200, len(ids))]
		args := make([]any, len(part))
		placeholders := make([]string, len(part))
		for i, id := range part {
			args[i] = id
			placeholders[i] = fmt.Sprintf("$%d", i+1)
		}
		rows, err := s.database.QueryContext(ctx, `SELECT id, COALESCE(username,''), COALESCE(display_name,'') FROM users WHERE id IN (`+strings.Join(placeholders, ",")+`)`, args...)
		if err != nil {
			return names
		}
		for rows.Next() {
			var id string
			var owner sandboxOwner
			if rows.Scan(&id, &owner.Username, &owner.Name) == nil {
				names[id] = owner
			}
		}
		rows.Close()
	}
	return names
}

func sleeping(state string) bool { return state == "exited" || state == "paused" }

// SandboxView is independent of session activity and business-history collection.
// Only the authenticated admin handler exposes this deployment-wide inventory.
func (s *Service) SandboxView(o Options) SandboxSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	now := time.Now().UTC()
	v := SandboxSnapshot{Node: s.node, Sampled: s.resourceAt, Status: "ready", Items: []Sandbox{}, Page: max(1, o.Page), Size: o.Size}
	if v.Size < 1 || v.Size > 100 {
		v.Size = 24
	}
	if s.resourcesError {
		v.Status = "resources_unavailable"
	} else if v.Sampled.IsZero() {
		v.Status = "starting"
	} else if now.Sub(v.Sampled) > 15*time.Second {
		v.Status = "stale"
	}
	query := strings.ToLower(strings.TrimSpace(o.Query))
	for _, c := range s.containers {
		if !o.AllUsers && c.UserID != o.User {
			continue
		}
		owner := s.sandboxOwners[c.UserID]
		if query != "" && !strings.Contains(strings.ToLower(c.ID+" "+c.UserID+" "+owner.Username+" "+owner.Name), query) {
			continue
		}
		state := c.Sample.State
		if o.State == "running" && state != "running" || o.State == "sleeping" && !sleeping(state) || o.State == "other" && (state == "running" || sleeping(state)) {
			continue
		}
		r := c.Sample
		// Paused/stopped containers have no current process-resource samples.
		if state != "running" {
			r.CPU = nil
			r.Memory = nil
			r.Read = nil
			r.Write = nil
		}
		r.Stale = r.Stale || v.Status != "ready" || (state == "running" && now.Sub(r.SampledAt) > 15*time.Second)
		it := Sandbox{Key: r.ID, ID: c.ID, UserID: c.UserID, Username: owner.Username, DisplayName: owner.Name, Persistent: c.Persistent, Resource: r}
		if o.Presentation {
			it.ID = ""
			it.UserID = ""
			it.Username = ""
			it.DisplayName = ""
		}
		v.Items = append(v.Items, it)
		v.Total++
		switch {
		case state == "running":
			v.Running++
		case sleeping(state):
			v.Sleeping++
		default:
			v.Other++
		}
		if state == "running" && !r.Stale {
			if r.CPU != nil {
				v.CPU += *r.CPU
				v.CPUSamples++
			}
			if r.Memory != nil {
				v.Memory += *r.Memory
				v.MemorySamples++
			}
		}
	}
	sort.Slice(v.Items, func(i, j int) bool {
		a, b := v.Items[i], v.Items[j]
		if (a.Resource.State == "running") != (b.Resource.State == "running") {
			return a.Resource.State == "running"
		}
		return a.Key < b.Key
	})
	start := (v.Page - 1) * v.Size
	if start >= len(v.Items) {
		v.Items = []Sandbox{}
	} else {
		v.Items = v.Items[start:min(start+v.Size, len(v.Items))]
	}
	return v
}

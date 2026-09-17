package sessionconsole

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
)

type Sampler interface {
	Collect(context.Context) ([]sandboxmetrics.Container, error)
}
type Service struct {
	containers     []sandboxmetrics.Container
	sandboxOwners  map[string]sandboxOwner
	resourcesError bool
	missing        Counts
	resourceAt     time.Time
	database       *sql.DB
	store          *store
	sampler        Sampler
	node           string
	mu             sync.RWMutex
	snapshot       Snapshot
	history        map[string][]Point
	done           chan struct{}
	scanOffset     int
	scanGaps       map[string]bool
}
type Point struct {
	At     time.Time `json:"at"`
	CPU    *float64  `json:"cpu_cores"`
	Memory *uint64   `json:"memory_bytes"`
}

func New(database *sql.DB, workspace, node string, sampler Sampler) (*Service, error) {
	st, e := openStore(workspace, node)
	if e != nil {
		return nil, e
	}
	return &Service{database: database, store: st, scanGaps: map[string]bool{}, sampler: sampler, node: node, history: map[string][]Point{}, done: make(chan struct{}), snapshot: Snapshot{Node: node, Started: st.started, Status: "starting", Items: []Session{}, Resources: map[string]sandboxmetrics.Sample{}}}, nil
}
func (s *Service) Run(ctx context.Context) {
	defer close(s.done)
	defer s.store.close()
	resourceDone := make(chan struct{})
	go func() { defer close(resourceDone); s.sampleLoop(ctx) }()
	defer func() { <-resourceDone }()
	timer := time.NewTicker(5 * time.Second)
	defer timer.Stop()
	for {
		s.refresh(ctx)
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
}
func (s *Service) Wait() { <-s.done }
func (s *Service) catalog(ctx context.Context, now time.Time) ([]Session, error) {
	// One shallow directory listing establishes local presence for sessions that
	// predate activity leases. Never read their histories to populate the catalog.
	dirs, err := os.ReadDir(s.store.workspace)
	if err != nil {
		return nil, err
	}
	local := make(map[string]bool, len(dirs))
	for _, dir := range dirs {
		if dir.IsDir() {
			local[dir.Name()] = true
		}
	}

	rows, e := s.database.QueryContext(ctx, `SELECT s.id,COALESCE(s.user_id,''),COALESCE(s.intent,''),s.status,s.created_at,s.updated_at,COALESCE(s.model,''),COALESCE(s.solution_id,''),COALESCE(u.username,''),COALESCE(u.display_name,''),COALESCE(l.status,''),COALESCE(l.expires_at,''),COALESCE(l.started_at,''),CASE WHEN b.board_task_id IS NOT NULL THEN 'board_task' WHEN COALESCE(b.session_type,'')<>'' THEN 'board_conversation' ELSE 'chat' END FROM sessions s JOIN session_runtime r ON r.session_id=s.id LEFT JOIN session_activity_lease l ON l.session_id=s.id LEFT JOIN users u ON u.id=s.user_id LEFT JOIN agent_board_session b ON b.session_id=s.id WHERE r.runtime_type='sandbox' AND (substr(l.owner_id,1,$1)=$2 OR l.session_id IS NULL) ORDER BY s.created_at,s.id`, len(s.node)+1, s.node+":")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		var v Session
		var status, lease, expiry, started string
		if e = rows.Scan(&v.ID, &v.UserID, &v.Intent, &status, &v.Created, &v.Updated, &v.Model, &v.Solution, &v.Username, &v.DisplayName, &lease, &expiry, &started, &v.Source); e != nil {
			return nil, e
		}
		v.observed = lease != ""
		if !v.observed && !local[v.ID] {
			continue
		}
		v.Key = hash(s.node + "\x00" + v.ID)
		v.Number = "会话 " + v.Key[:6]
		v.Status = status
		v.State = RunState(status, lease, expiry, now)
		v.Resources = []string{}
		if v.State == "live" {
			v.Elapsed = now.Sub(parseTime(started)).Seconds()
			if v.Elapsed < 0 {
				v.Elapsed = 0
			}
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool {
		if (out[i].State == "live") != (out[j].State == "live") {
			return out[i].State == "live"
		}
		a, b := parseTime(out[i].Updated), parseTime(out[j].Updated)
		if !a.Equal(b) {
			return a.After(b)
		}
		return out[i].ID < out[j].ID
	})
	return out, rows.Err()
}
func (s *Service) refresh(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	now := time.Now().UTC()
	// Read the catalog after deletion maintenance so archived sessions cannot
	// be replayed from a catalog snapshot taken before their deletion.
	businessOK := s.maintain(ctx, now) == nil
	items, e := s.catalog(ctx, now)
	if e != nil {
		s.fail("unavailable", e)
		return
	}
	resources := map[string]sandboxmetrics.Sample{}
	s.mu.RLock()
	containers := append([]sandboxmetrics.Container{}, s.containers...)
	resourceError := s.resourcesError
	resourceAt := s.resourceAt
	s.mu.RUnlock()
	status := "ready"
	if resourceError {
		status = "resources_unavailable"
	}
	for _, c := range containers {
		c.Sample.Stale = c.Sample.Stale || resourceError
		resources[c.Sample.ID] = c.Sample
	}
	// A shared persistent container is a resource association, never a reason to
	// merge the session business identities. Ephemeral ownership uses session ID.
	for i := range items {
		for _, c := range containers {
			if c.SessionID == items[i].ID || (c.Persistent && c.UserID != "" && c.UserID == items[i].UserID) {
				items[i].Resources = append(items[i].Resources, c.Sample.ID)
				v := resources[c.Sample.ID]
				v.Sessions++
				resources[c.Sample.ID] = v
			}
		}
	}
	// Bound background history IO independently of catalog/metrics publication.
	// Prioritize running/recently updated sessions (including just-finished runs),
	// then rotate through the full catalog fairly.
	scanCtx, scanCancel := context.WithTimeout(ctx, 2*time.Second)
	budget := int64(16 << 20)
	consume := func(i int, limit int64) {
		used, gap, err := s.store.consume(scanCtx, items[i], min(budget, limit))
		budget -= used
		s.scanGaps[items[i].ID] = gap || err != nil
	}
	for i := 0; i < min(16, len(items)) && budget > 0 && scanCtx.Err() == nil; i++ {
		consume(i, 256<<10)
	}
	for n := 0; n < min(96, len(items)) && budget > 0 && scanCtx.Err() == nil; n++ {
		s.scanOffset %= len(items)
		consume(s.scanOffset, 1<<20)
		s.scanOffset++
	}
	scanCancel()
	pending := 0
	for i := range items {
		gap, seen := s.scanGaps[items[i].ID]
		items[i].Pending = !seen || s.store.pending[items[i].ID]
		items[i].Gap = gap && !items[i].Pending
		if items[i].Pending {
			pending++
		}
	}
	if e = s.store.selections(ctx, items); e != nil {
		businessOK = false
	}
	if e = s.collectCalls(ctx, now); e != nil {
		businessOK = false
	}
	counts, e := s.store.counts(ctx, now)
	if e != nil {
		businessOK = false
	}
	for i := range items {
		items[i].Counts = counts[items[i].ID]
		if items[i].Counts.Rate == nil && items[i].Counts.Calls == 0 && businessOK && now.Sub(s.store.started) >= time.Minute {
			zero := float64(0)
			items[i].Counts.Rate = &zero
		}
	}
	water := now
	if pending > 0 {
		status = "catching_up"
	}
	if !businessOK {
		status = "catching_up"
		s.mu.RLock()
		water = s.snapshot.BusinessAt
		s.mu.RUnlock()
	}
	// Resource health is independent of history progress; never hide a failure
	// behind the (potentially long-running) lifetime backfill.
	if resourceError {
		status = "resources_unavailable"
	}
	snap := Snapshot{Node: s.node, Started: s.store.started, Sampled: resourceAt, BusinessAt: water, Status: status, Items: items, Resources: resources}
	s.mu.Lock()
	s.snapshot = snap
	present := map[string]bool{}
	for _, it := range items {
		present[it.ID] = true
	}
	for id := range s.scanGaps {
		if !present[id] {
			delete(s.scanGaps, id)
			delete(s.store.pending, id)
		}
	}
	s.missing = Counts{}
	for id, c := range counts {
		if !present[id] {
			s.missing.Turns += c.Turns
			s.missing.Estimated += c.Estimated
			s.missing.Files += c.Files
			s.missing.Calls += c.Calls
			s.missing.Tokens += c.Tokens
			s.missing.Known += c.Known
			s.missing.Errors += c.Errors
		}
	}
	for id, r := range resources {
		if r.Stale {
			continue
		}
		points := s.history[id]
		if len(points) == 0 || !points[len(points)-1].At.Equal(r.SampledAt) {
			points = append(points, Point{At: r.SampledAt, CPU: r.CPU, Memory: r.Memory})
		}
		if len(points) > 180 {
			points = points[len(points)-180:]
		}
		s.history[id] = points
	}
	for id := range s.history {
		if _, ok := resources[id]; !ok {
			delete(s.history, id)
		}
	}
	s.mu.Unlock()
}
func (s *Service) fail(status string, e error) {
	slog.Warn("session console collector", "error", e)
	s.mu.Lock()
	s.snapshot.Status = status
	s.mu.Unlock()
}

// Only the trailing completed-call window is displayed. Re-querying that small
// indexed window naturally includes late commits without a fragile max-id cursor.
func (s *Service) collectCalls(ctx context.Context, now time.Time) error {
	since := now.Add(-time.Minute)
	if since.Before(s.store.started) {
		since = s.store.started
	}
	rows, e := s.database.QueryContext(ctx, `SELECT m.id,m.session_id,m.finished_at,m.completion_tokens,CASE WHEN COALESCE(m.error,'')='' THEN 0 ELSE 1 END FROM llm_call_metrics m JOIN session_runtime r ON r.session_id=m.session_id WHERE m.finished_at >= $1 AND r.runtime_type='sandbox' AND m.node_id=$2`, since.Add(-time.Second).UTC().Format("2006-01-02T15:04:05"), s.node)
	if e != nil {
		return e
	}
	defer rows.Close()
	tx, e := s.store.db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.ExecContext(ctx, `DELETE FROM calls`); e != nil {
		return e
	}
	for rows.Next() {
		var id, sid, at string
		var tokens sql.NullInt64
		var failed int
		if e = rows.Scan(&id, &sid, &at, &tokens, &failed); e != nil {
			return e
		}
		if parseTime(at).Before(since) || parseTime(at).After(now) {
			continue
		}
		if _, e = tx.ExecContext(ctx, `INSERT OR REPLACE INTO calls VALUES(?,?,?,?,?)`, id, sid, parseTime(at).UTC().Format(timeFormat), tokens, failed); e != nil {
			return e
		}
	}
	if e = rows.Err(); e != nil {
		return e
	}
	return tx.Commit()
}
func (s *Service) View(o Options) Snapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v := s.snapshot
	v.Items = []Session{}
	v.Resources = map[string]sandboxmetrics.Sample{}
	v.Page = o.Page
	v.PageSize = o.Size
	if v.Page < 1 {
		v.Page = 1
	}
	if v.PageSize < 1 || v.PageSize > 100 {
		v.PageSize = 24
	}
	q := strings.ToLower(strings.TrimSpace(o.Query))
	now := time.Now().UTC()
	for _, it := range s.snapshot.Items {
		if !o.AllUsers && it.UserID != o.User {
			continue
		}
		if o.Today && it.State != "live" && it.State != "stale" && Day(parseTime(it.Updated)) != Day(now) {
			continue
		}
		if o.State != "" && o.State != "all" {
			if o.State == "running" {
				if it.State != "live" && it.State != "stale" {
					continue
				}
			} else if o.State == "active" {
				if it.Counts.Calls == 0 {
					continue
				}
			} else if o.State == "error" {
				attention := it.Gap || it.State == "failed" || it.State == "stale" || s.resourcesError
				for _, id := range it.Resources {
					if r, ok := s.snapshot.Resources[id]; ok && (r.Stale || now.Sub(r.SampledAt) > 15*time.Second) {
						attention = true
					}
				}
				if !attention {
					continue
				}
			} else if it.State != o.State {
				continue
			}
		}
		if q != "" && !strings.Contains(strings.ToLower(it.Intent+" "+it.ID+" "+it.Number+" "+it.Username+" "+it.DisplayName), q) {
			continue
		}
		v.Total++
		if it.Pending {
			v.Backfilling++
		}
		if it.State == "live" {
			v.Live++
		}
		v.Totals.Turns += it.Counts.Turns
		v.Totals.Estimated += it.Counts.Estimated
		v.Totals.Files += it.Counts.Files
		v.Totals.Calls += it.Counts.Calls
		v.Totals.Tokens += it.Counts.Tokens
		v.Totals.Known += it.Counts.Known
		v.Totals.Errors += it.Counts.Errors
		for _, id := range it.Resources {
			if r, ok := s.snapshot.Resources[id]; ok {
				if now.Sub(r.SampledAt) > 15*time.Second {
					r.Stale = true
				}
				v.Resources[id] = r
			}
		}
		if o.Presentation {
			it.ID = ""
			it.UserID = ""
			it.Username = ""
			it.DisplayName = ""
			it.Intent = ""
			it.Model = ""
			it.Reasoning = ""
			it.Solution = ""
		}
		v.Items = append(v.Items, it)
	}
	if o.AllUsers && q == "" && (o.State == "all" || o.State == "") {
		v.Totals.Turns += s.missing.Turns
		v.Totals.Estimated += s.missing.Estimated
		v.Totals.Files += s.missing.Files
		v.Totals.Calls += s.missing.Calls
		v.Totals.Tokens += s.missing.Tokens
		v.Totals.Known += s.missing.Known
		v.Totals.Errors += s.missing.Errors
	}
	for _, r := range v.Resources {
		if r.State == "running" {
			v.Online++
		}
	}
	if !v.BusinessAt.IsZero() && now.Sub(v.Started) >= time.Minute && (v.Totals.Known > 0 || v.Totals.Calls == 0) {
		rate := float64(v.Totals.Tokens) / 60
		v.Totals.Rate = &rate
	}
	start := (v.Page - 1) * v.PageSize
	if o.Offset != nil {
		start = max(0, *o.Offset)
	}
	if start >= len(v.Items) {
		v.Items = []Session{}
	} else {
		v.Items = v.Items[start:min(start+v.PageSize, len(v.Items))]
	}
	pageResources := map[string]sandboxmetrics.Sample{}
	for _, it := range v.Items {
		for _, id := range it.Resources {
			pageResources[id] = v.Resources[id]
		}
	}
	v.Resources = pageResources
	if now.Sub(v.Sampled) > 15*time.Second && v.Status == "ready" {
		v.Status = "stale"
	}
	return v
}
func (s *Service) Series(key string) (map[string][]Point, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, it := range s.snapshot.Items {
		if it.Key == key {
			out := map[string][]Point{}
			for _, id := range it.Resources {
				out[id] = append([]Point{}, s.history[id]...)
			}
			return out, true
		}
	}
	return nil, false
}
func (s *Service) Users() []map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	users := map[string]map[string]string{}
	for _, it := range s.snapshot.Items {
		users[it.UserID] = map[string]string{"id": it.UserID, "username": it.Username, "display_name": it.DisplayName}
	}
	for _, c := range s.containers {
		if c.UserID != "" {
			owner := s.sandboxOwners[c.UserID]
			if _, exists := users[c.UserID]; !exists {
				users[c.UserID] = map[string]string{"id": c.UserID, "username": owner.Username, "display_name": owner.Name}
			}
		}
	}
	out := []map[string]string{}
	for _, v := range users {
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["id"] < out[j]["id"] })
	return out
}
func (s *Service) CheckNode(node string) error {
	if node != "" && node != s.node {
		return fmt.Errorf("node_mismatch")
	}
	return nil
}

func (s *Service) sampleLoop(ctx context.Context) {
	timer := time.NewTicker(5 * time.Second)
	defer timer.Stop()
	for {
		if s.sampler != nil {
			sampleCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			containers, err := s.sampler.Collect(sampleCtx)
			cancel()
			var owners map[string]sandboxOwner
			if err == nil {
				namesCtx, namesCancel := context.WithTimeout(ctx, time.Second)
				owners = s.sandboxNames(namesCtx, containers)
				namesCancel()
			}
			s.mu.Lock()
			if err != nil && !s.resourcesError && ctx.Err() == nil {
				slog.Warn("session console Docker sampling failed", "error", err)
			}
			s.resourcesError = err != nil
			if err == nil {
				s.containers = containers
				s.sandboxOwners = owners
				s.resourceAt = time.Now().UTC()
			}
			s.mu.Unlock()
		} else {
			s.mu.Lock()
			s.resourcesError = true
			s.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
	}
}

// A missing local lease means migration, not deletion. Keep its cursor and
// identities until the session is actually deleted from the shared catalog.
func (s *Service) maintain(ctx context.Context, now time.Time) error {
	if now.Before(s.store.nextMaintenance) {
		return nil
	}
	rows, e := s.database.QueryContext(ctx, `SELECT id FROM sessions`)
	if e != nil {
		return e
	}
	items := []Session{}
	for rows.Next() {
		var it Session
		if e = rows.Scan(&it.ID); e != nil {
			rows.Close()
			return e
		}
		items = append(items, it)
	}
	e = rows.Err()
	rows.Close()
	if e != nil {
		return e
	}
	return s.store.maintain(ctx, items, now)
}

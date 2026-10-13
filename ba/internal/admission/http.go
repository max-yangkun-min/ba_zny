// Package admission bounds HTTP execution and owner forwarding without authenticating requests.
package admission

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/metrics"
)

const BusyDetail = "request capacity is busy; retry later"

// Ordinary requests leave capacity for another user and for public/control calls.
//
// ordinaryTotal is this gateway's concurrency gate for ordinary traffic. Python
// runs its own ordinary pool on top of it (deployment total 512, divided by its
// worker count), so the two layers only stay out of each other's way while the
// gateway stays the tighter bound. Keep this below
// 512/python_workers, otherwise Python becomes the binding gate for some worker
// counts and tuning this value alone stops having any effect.
//
// Keep it above ordinaryUser, otherwise one user's own allowance can exhaust
// the pool and 429 everyone, including themselves.
//
// Override with BLADE_AGENT_HTTP_ADMISSION_LIMITS (for example
// "ordinary=256,control=16"); unset keeps the defaults below.
const (
	ordinaryTotal  = 128
	ordinaryUser   = 20
	controlTotal   = 8
	controlUser    = 2
	transportTotal = 64
)

// limitsEnvName is shared with Python's http_admission so a single deployment
// value sizes both gates.
const limitsEnvName = "BLADE_AGENT_HTTP_ADMISSION_LIMITS"

// OrdinaryTotal reports the effective ordinary-pool concurrency budget.
//
// Exported so capacity tests can size their own load from the configured value
// instead of repeating it: a hardcoded request count stops reaching the limit
// the moment this budget changes, and the test then fails on a timeout rather
// than on the behaviour it means to check.
func OrdinaryTotal() int { return envLimits()[groupOrdinary].total }

const (
	groupOrdinary = 0
	groupControl  = 1
	// groupTransport has no per-user cap; see AdmitVerifiedUser.
	groupTransport = 2
)

type limits struct{ total, perUser int }
type userKey struct {
	group int
	user  string
}
type rejectionKey struct {
	group       int
	route, user string
}

type Budgets struct {
	mu       sync.Mutex
	limits   [3]limits
	active   [3]int
	users    map[userKey]int
	rejected map[string]int
	samples  map[rejectionKey]int
	omitted  int
	logTimer *time.Timer
}

func New() *Budgets {
	return &Budgets{
		limits: envLimits(),
		users:  make(map[userKey]int),
	}
}

// envLimits applies BLADE_AGENT_HTTP_ADMISSION_LIMITS over the defaults.
//
// Only the totals are overridable: the per-user caps are a product decision,
// not a sizing knob. Malformed entries are ignored rather than fatal, so a typo
// degrades to the default instead of refusing to serve traffic.
func envLimits() [3]limits {
	limits := [3]limits{
		{ordinaryTotal, ordinaryUser},
		{controlTotal, controlUser},
		{transportTotal, 0},
	}
	raw := strings.TrimSpace(os.Getenv(limitsEnvName))
	if raw == "" {
		return limits
	}
	byName := map[string]int{
		"ordinary":  groupOrdinary,
		"control":   groupControl,
		"transport": groupTransport,
	}
	for _, item := range strings.Split(raw, ",") {
		name, value, found := strings.Cut(item, "=")
		group, known := byName[strings.TrimSpace(name)]
		if !found || !known {
			continue
		}
		total, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || total < 1 {
			log.Printf("admission: ignoring %s limit %q", strings.TrimSpace(name), value)
			continue
		}
		limits[group].total = total
	}
	return limits
}

type requestKey struct{}
type requestLease struct {
	budgets *Budgets
	group   int
	user    string
	closed  bool
	route   string
}

func requestRouteFamily(r *http.Request) string {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) >= 4 && parts[0] == "api" && parts[1] == "sessions" {
		switch parts[3] {
		case "app-cli", "ls", "stop", "background-tasks":
			return parts[3]
		case "files", "serve", "upload", "export":
			return "workspace-transfer"
		case "browser":
			if len(parts) >= 5 && parts[4] == "health" {
				return parts[3] + "-health"
			}
		}
		return "sessions"
	}
	if len(parts) >= 2 && parts[0] == "api" {
		switch parts[1] {
		case "observability", "search", "sessions", "agent-board", "auth", "version", "chat-groups", "projects", "daemon", "scheduled-tasks":
			return parts[1]
		}
	}
	return "other"
}

func requestGroup(r *http.Request) int {
	path := strings.TrimRight(r.URL.Path, "/")
	if r.Method == http.MethodOptions || path == "/api/version" || path == "/health" || path == "/healthz" || path == "/readyz" || (r.Method == http.MethodGet && path == "/api/health") {
		return 1
	}
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if IsAgentTransport(r) || isSandboxPortUpgrade(r) {
		return 2
	}
	// Keep these owner-routable control shapes aligned with Python's
	// http_admission.request_class. Other Python routes retain its own pools.
	if r.Method == http.MethodPost {
		if len(parts) == 5 && parts[0] == "api" && parts[1] == "browser-extension" && parts[2] == "sessions" && parts[4] == "stop" {
			return 1
		}
		if len(parts) >= 4 && parts[0] == "api" && parts[1] == "sessions" {
			if (len(parts) == 4 && parts[3] == "stop") || (len(parts) == 6 && parts[3] == "background-tasks" && parts[5] == "stop") {
				return 1
			}
		}
	}
	if r.Method == http.MethodDelete && len(parts) == 7 && parts[0] == "api" && parts[1] == "sessions" && parts[3] == "computers" && parts[5] == "exec" {
		return 1
	}
	return 0
}

// IsAgentTransport identifies supported agent/app stream routes, regardless
// of owner-routing configuration or caller-supplied Upgrade headers.
func IsAgentTransport(r *http.Request) bool {
	path := strings.TrimRight(r.URL.Path, "/")
	if path == "/api/app-tools/connect" {
		return r.Method == http.MethodGet
	}
	if path == "/socket.io" {
		return r.Method == http.MethodGet || r.Method == http.MethodPost
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	return r.Method == http.MethodGet && len(parts) == 5 && parts[0] == "api" && parts[1] == "sessions" && parts[3] == "browser" && parts[4] == "stream"
}

// isSandboxPortUpgrade reports a WebSocket upgrade to a sandbox preview port.
//
// These connections are long-lived — a dev server's hot-reload socket stays
// open for as long as the page does — and the proxy holds its lease for the
// whole connection. Charging them to the ordinary pool would let a handful of
// idle preview tabs consume a user's entire per-user budget and turn their
// ordinary requests into 429s, which is the kind of failure that only appears
// under real use.
//
// Python takes no admission lease at all for a WebSocket scope, so bounding
// these is new rather than equivalent. The transport pool is where the other
// long-lived streams already live, and it has no per-user cap.
func isSandboxPortUpgrade(r *http.Request) bool {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	return len(parts) >= 3 && parts[0] == "proxy"
}

func groupName(group int) string {
	return [...]string{"ordinary", "control", "transport"}[group]
}

// Handler reserves once per process hop, including nested owner/native wrappers.
func (b *Budgets) Handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if lease, ok := r.Context().Value(requestKey{}).(*requestLease); ok && lease.budgets == b {
			next.ServeHTTP(w, r)
			return
		}
		group := requestGroup(r)
		family := requestRouteFamily(r)
		b.mu.Lock()
		if b.active[group] >= b.limits[group].total {
			b.recordRejectionLocked(group, "", family)
			b.mu.Unlock()
			// Published after the lock is released: a Prometheus observation takes
			// its own lock, and holding this one across it would make every
			// admission decision wait on the metrics registry.
			metrics.ObserveAdmissionRejection(groupName(group), "global", family)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "1")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": BusyDetail})
			return
		}
		b.active[group]++
		lease := &requestLease{budgets: b, group: group, route: family}
		b.mu.Unlock()
		// A delta, not the captured count: see ObserveAdmissionActive.
		metrics.ObserveAdmissionActive(groupName(group), 1)
		defer lease.close()
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestKey{}, lease)))
	})
}

// AdmitVerifiedUser is invoked only after the existing whoami response has been
// validated. Repeated consumers of one request context share one reservation.
func AdmitVerifiedUser(ctx context.Context, userID string) bool {
	lease, ok := ctx.Value(requestKey{}).(*requestLease)
	if !ok {
		return true
	}
	b := lease.budgets
	group, family, rejected := b.admitLocked(lease, userID)
	if rejected {
		// Same reasoning as the global rejection above: the observation happens
		// after b.mu is released, so a metrics lock never sits inside admission.
		metrics.ObserveAdmissionRejection(groupName(group), "user", family)
	}
	return !rejected
}

// admitLocked performs the per-user reservation and reports a rejection for the
// caller to publish. Returning the decision instead of observing inside keeps
// the metrics call off the locked path.
func (b *Budgets) admitLocked(lease *requestLease, userID string) (group int, family string, rejected bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if lease.closed || userID == "" {
		return lease.group, lease.route, true
	}
	if lease.user != "" {
		return lease.group, lease.route, lease.user != userID
	}
	if b.limits[lease.group].perUser == 0 {
		return lease.group, lease.route, false // Transport has a global bound, without a second authentication.
	}
	key := userKey{lease.group, userID}
	if b.users[key] >= b.limits[lease.group].perUser {
		b.recordRejectionLocked(lease.group, userID, lease.route)
		return lease.group, lease.route, true
	}
	lease.user = userID
	b.users[key]++
	return lease.group, lease.route, false
}

// A single timer batches counts and at most 32 user samples per window. No
// request writes logs, and a slow log sink cannot spawn more logging workers.
func (b *Budgets) recordRejectionLocked(group int, userID, family string) {
	category := groupName(group)
	kind := "global"
	if userID != "" {
		kind = "user"
	}
	if b.rejected == nil {
		b.rejected = make(map[string]int)
	}
	b.rejected[category+"."+kind]++
	if len(userID) > 128 {
		userID = fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(userID)))
	}
	if b.samples == nil {
		b.samples = make(map[rejectionKey]int)
	}
	key := rejectionKey{group, family, userID}
	if _, ok := b.samples[key]; ok || len(b.samples) < 32 {
		b.samples[key]++
	} else {
		b.omitted++
	}
	if b.logTimer == nil {
		b.logTimer = time.AfterFunc(10*time.Second, b.flushRejections)
	}
}

func (b *Budgets) flushRejections() {
	b.mu.Lock()
	type sample struct {
		Category string `json:"category"`
		Route    string `json:"route"`
		User     string `json:"user_id"`
		Count    int    `json:"count"`
	}
	users := make([]sample, 0, len(b.samples))
	for key, count := range b.samples {
		category := groupName(key.group)
		users = append(users, sample{category, key.route, key.user, count})
	}
	report := map[string]any{"component": "go", "counts": b.rejected, "samples": users, "omitted_sample_events": b.omitted}
	b.rejected, b.samples, b.omitted = nil, nil, 0
	b.mu.Unlock()
	encoded, _ := json.Marshal(report)
	log.Printf("http_admission_rejected %s", encoded)
	b.mu.Lock()
	b.logTimer = nil
	if len(b.rejected) != 0 {
		b.logTimer = time.AfterFunc(10*time.Second, b.flushRejections)
	}
	b.mu.Unlock()
}

func (r *requestLease) close() {
	b := r.budgets
	b.mu.Lock()
	if r.closed {
		b.mu.Unlock()
		return
	}
	r.closed = true
	b.active[r.group]--
	if r.user != "" {
		key := userKey{r.group, r.user}
		b.users[key]--
		if b.users[key] == 0 {
			delete(b.users, key)
		}
	}
	b.mu.Unlock()
	// The gauge tracks the live lease count, so it is released as well as
	// acquired; a counter that only ever rose would not show capacity returning
	// after a burst.
	metrics.ObserveAdmissionActive(groupName(r.group), -1)
}

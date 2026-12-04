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

const (
	ordinaryTotal  = 128
	ordinaryUser   = 256
	controlTotal   = 8
	controlUser    = 2
	transportTotal = 64
)

const limitsEnvName = "BLADE_AGENT_HTTP_ADMISSION_LIMITS"

// OrdinaryTotal reports the effective ordinary-pool concurrency budget.
//
// Exported so capacity tests can size their own load from the configured value
// instead of repeating it: a hardcoded request count stops reaching the limit
// the moment this budget changes, and the test then fails on a timeout rather
// than on the behaviour it means to check.
func OrdinaryTotal() int { return envLimits()[groupOrdinary].total }

const (
	groupOrdinary  = 0
	groupControl   = 1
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
	if path == "/api/app-tools/connect" || path == "/api/app-channels/connect" || path == "/api/browser/ws" {
		return r.Method == http.MethodGet
	}
	if path == "/socket.io" {
		return r.Method == http.MethodGet || r.Method == http.MethodPost
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	return r.Method == http.MethodGet && len(parts) == 5 && parts[0] == "api" && parts[1] == "sessions" && parts[3] == "browser" && parts[4] == "stream"
}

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
		if metrics.IsScrape(r) {
			next.ServeHTTP(w, r)
			return
		}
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
		metrics.ObserveAdmissionActive(groupName(group), 1)
		defer lease.close()
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestKey{}, lease)))
	})
}

// ReleaseAfterUpgrade releases the HTTP reservation when a handler takes
// ownership of the upgraded socket.
func ReleaseAfterUpgrade(ctx context.Context) {
	if lease, ok := ctx.Value(requestKey{}).(*requestLease); ok {
		lease.close()
	}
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
		metrics.ObserveAdmissionRejection(groupName(group), "user", family)
	}
	return !rejected
}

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
		return lease.group, lease.route, false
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
	metrics.ObserveAdmissionActive(groupName(r.group), -1)
}

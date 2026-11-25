package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/packevents"
	"github.com/blade-hq/blade-agent/ba/internal/packfn"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
)

const packEventsPath = "/api/packs/{name}/events"
const packEventPath = "/api/packs/{name}/events/{event}"
const packSessionMembershipPath = "/api/packs/{name}/sessions/{session_id}/membership"
const packSessionByTagPath = "/api/packs/{name}/sessions/by-tag"

type packEventService struct {
	workspace string
	cursor    packevents.PendingCursor
	store     packevents.Store
	queue     chatqueue.Store
	auth      *auth.Client
	history   func(context.Context, string) (sessions.History, error)
	create    func(context.Context, string, string, string) error
	notify    func(context.Context, string) error
}

func (s *packEventService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(s.auth, http.HandlerFunc(s.serve)).ServeHTTP(w, r)
}
func (s *packEventService) serve(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	if sid := r.PathValue("session_id"); sid != "" {
		if _, err := s.store.OwnedSession(r.Context(), user, r.PathValue("name"), sid); err != nil {
			writePackSessionError(w, err)
			return
		}
		writeSearchJSON(w, http.StatusOK, map[string]string{"session_id": sid})
		return
	}
	if r.Method == http.MethodGet && r.PathValue("event") == "" {
		sid, err := s.store.SessionByTag(r.Context(), user, r.PathValue("name"), r.URL.Query().Get("tag"))
		if err != nil {
			writeSearchProblem(w, http.StatusNotFound, "找不到该案件的对话")
			return
		}
		writeSearchJSON(w, http.StatusOK, map[string]string{"session_id": sid})
		return
	}
	var e packevents.Event
	var err error
	if r.Method == http.MethodGet {
		e, err = s.store.Get(r.Context(), user, r.PathValue("name"), r.PathValue("event"))
	} else {
		var in packEventInput
		in, err = readPackEvent(w, r)
		if err == nil {
			e, err = s.store.Admit(r.Context(), user, r.PathValue("name"), in.Key, in.Type, in.Payload)
		}

	}
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, sql.ErrNoRows) {
			writeSearchProblem(w, http.StatusNotFound, "找不到事件")
			return
		}
		if errors.Is(err, packevents.ErrUnavailable) {
			status = http.StatusNotFound
		}
		writeSearchProblem(w, status, err.Error())
		return
	}
	writeSearchJSON(w, http.StatusAccepted, e)
}

func writePackSessionError(w http.ResponseWriter, err error) {
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, packevents.ErrUnavailable) {
		writeSearchProblem(w, http.StatusNotFound, "对话不存在")
		return
	}
	writeSearchProblem(w, http.StatusInternalServerError, "暂时无法读取对话")
}

func (s *packEventService) scan(ctx context.Context) error {
	events, err := s.store.Pending(ctx, &s.cursor)
	if err != nil {
		return err
	}
	waiting := 0
	defer func() {
		if waiting > 0 {
			log.Printf("pack event planning waits for the function engine: events=%d error=%v", waiting, packfn.Status().Err)
		}
	}()
	for _, e := range events {
		if err = s.store.Plan(ctx, e, s.history); err != nil {
			if errors.Is(err, packfn.ErrNotReady) {
				waiting++
				continue
			}
			log.Printf("pack event planning deferred: event=%s error=%v", e.ID, err)
			continue
		}
		current, err := s.store.Get(ctx, e.User, e.Pack, e.ID)
		if err != nil {
			return err
		}
		if current.Status == "pending" && current.Planned {
			if err = s.store.Deliver(ctx, current, s.queue, s.create, s.notify, s.history); err != nil {
				log.Printf("pack event delivery deferred: event=%s error=%v", e.ID, err)
			}
		}
	}
	return ctx.Err()
}

func (s *packEventService) run(ctx context.Context) error {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if err := s.scan(ctx); err != nil && ctx.Err() == nil {
				log.Printf("pack events scan: %v", err)
			}
		}
	}
}

// Validate queued pack origins at the retained business preparation boundary as
// well: a Redis delivery may outlive pack disable or an uncertain gateway reply.
func packEventPrepareHandler(next http.Handler, store packevents.Store, history func(context.Context, string) (sessions.History, error)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/prepare" {
			next.ServeHTTP(w, r)
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		if err != nil {
			writeSearchProblem(w, 400, "运行准备参数错误")
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		var in struct {
			User    string `json:"user_id"`
			Session string `json:"session_id"`
			Input   struct {
				Request string `json:"client_request_id"`
				Reason  string `json:"start_reason"`
			} `json:"input"`
		}
		if json.Unmarshal(raw, &in) != nil {
			writeSearchProblem(w, 400, "运行准备参数错误")
			return
		}
		if in.Input.Reason == "pack-event" {
			// Only the active durable run may retain its original event identity.
			h, readErr := history(r.Context(), in.Session)
			if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				writeSearchProblem(w, 503, "运行历史暂时不可用")
				return
			}
			recovered, recoveryErr := runner.RecoveryRequest(h)
			if recoveryErr == nil && recovered.UserID == in.User && recovered.SessionID == in.Session && recovered.Input != nil && recovered.Input.StartReason == "pack-event" && recovered.Input.ClientRequestID == in.Input.Request {
				next.ServeHTTP(w, r)
				return
			}
			if source, lookupErr := store.SourceForRequest(r.Context(), in.User, in.Session, in.Input.Request); lookupErr != nil || source == nil {
				writeSearchProblem(w, 409, "百变包已停用，事件不再触发处理")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

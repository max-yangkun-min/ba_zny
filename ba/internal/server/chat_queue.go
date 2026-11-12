package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"log"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

type queueBusiness struct {
	store          chatqueue.Store
	access         runnerstream.Access
	broadcast      func(context.Context, string, string, any) error
	workspace      string
	license        func(context.Context, socketiogateway.Identity) error
	notify         func(context.Context, string) error
	control        func(context.Context, string) (runnerControlState, error)
	controlHistory func(context.Context, string, sessions.History) (runnerControlState, error)
	command        func(context.Context, string, runner.Command) error
	reconcile      func(context.Context, string) error
}

func (q queueBusiness) handlers() map[string]socketiogateway.BusinessHandler {
	store, access, broadcast := q.store, q.access, q.broadcast

	handlers := map[string]socketiogateway.BusinessHandler{}
	for _, name := range []string{"chat:queue:list", "chat:queue:request", "chat:queue:update", "chat:queue:reorder", "chat:queue:cancel", "chat:append", "chat:queue:resume", "chat:queue:deliver"} {
		event := name
		handlers[event] = func(ctx context.Context, identity socketiogateway.Identity, args []any) (any, error) {
			invalid := map[string]any{"status": "error", "message": "Invalid payload"}
			if len(args) != 1 {
				return invalid, nil
			}
			raw, e := json.Marshal(args[0])
			if e != nil {
				return invalid, nil
			}
			var p struct {
				SessionID  string          `json:"session_id"`
				ItemID     string          `json:"item_id"`
				RequestID  string          `json:"client_request_id"`
				Message    string          `json:"message"`
				Version    *int64          `json:"expected_version"`
				Revision   *int64          `json:"expected_revision"`
				OrderedIDs []string        `json:"ordered_ids"`
				Options    json.RawMessage `json:"prepared_options"`
				InputKind  string          `json:"input_kind"`
				ReceivedAt string          `json:"received_at"`
				TimeZone   string          `json:"time_zone"`
			}
			if e = json.Unmarshal(raw, &p); e != nil || p.SessionID == "" {
				return invalid, nil
			}
			switch event {
			case "chat:append":
				if p.RequestID == "" {
					var fields map[string]json.RawMessage
					if err := json.Unmarshal(raw, &fields); err != nil {
						return invalid, nil
					}
					if supplied, exists := fields["client_request_id"]; exists && string(supplied) != "null" {
						return invalid, nil
					}
				}
				if p.Message == "" || (p.RequestID != "" && !textWithin(p.RequestID, 1, 128)) {
					return invalid, nil
				}
				if p.Options, e = normalizePreparedOptions(p.Options); e != nil {
					return invalid, nil
				}
				if p.Options != nil && p.RequestID == "" {
					return invalid, nil
				}
			case "chat:queue:request":
				if p.RequestID == "" || utf8.RuneCountInString(p.RequestID) > 128 {
					return invalid, nil
				}
			case "chat:queue:update", "chat:queue:deliver":
				if p.ItemID == "" || (event == "chat:queue:update" && p.Message == "") || p.Version == nil || *p.Version < 1 {
					return invalid, nil
				}
			case "chat:queue:cancel":
				if p.ItemID == "" || (p.Version != nil && *p.Version < 1) {
					return invalid, nil
				}
			case "chat:queue:reorder":
				if p.Revision == nil || *p.Revision < 0 || p.OrderedIDs == nil {
					return invalid, nil
				}
			}
			level, e := access(ctx, identity.UserID, p.SessionID)
			if e != nil {
				return nil, e
			}
			if level != "owner" {
				return map[string]any{"status": "error", "message": "Access denied"}, nil
			}
			if q.license != nil {
				if err := q.license(ctx, identity); err != nil {
					return nil, err
				}
			}
			if event == "chat:append" || event == "chat:queue:deliver" || event == "chat:queue:resume" {
				if err := refreshSessionAccessHost(q.workspace, p.SessionID, identity.AccessHost); err != nil {
					return nil, err
				}
			}
			if event == "chat:queue:request" {
				r, e := store.Prepared(ctx, p.SessionID, p.RequestID)
				r.Options = nil
				return r, e
			}
			var snapshot chatqueue.Snapshot
			switch event {
			case "chat:append":
				var request *string
				if p.RequestID != "" {
					request = &p.RequestID
				}
				snapshot, e = q.enqueue(ctx, p.SessionID, p.Message, request, p.Options)
				if e == nil && (p.InputKind != "" || p.ReceivedAt != "" || p.TimeZone != "") {
					if itemID := queuedItemID(snapshot, request); itemID != "" {
						_ = saveQueueInputMeta(q.workspace, p.SessionID, itemID, queueInputMeta{
							InputKind:  strings.TrimSpace(p.InputKind),
							ReceivedAt: strings.TrimSpace(p.ReceivedAt),
							TimeZone:   strings.TrimSpace(p.TimeZone),
						})
					}
				}
			case "chat:queue:deliver":
				snapshot, e = q.deliver(ctx, p.SessionID, p.ItemID, *p.Version)
			case "chat:queue:resume":
				snapshot, e = store.Pause(ctx, p.SessionID, false, nil, false)
			case "chat:queue:list":
				snapshot, e = store.Snapshot(ctx, p.SessionID)
			case "chat:queue:update":
				snapshot, e = store.Update(ctx, p.SessionID, p.ItemID, p.Message, *p.Version)
			case "chat:queue:cancel":
				item, lookupErr := store.Item(ctx, p.SessionID, p.ItemID)
				if lookupErr != nil && !errors.Is(lookupErr, sql.ErrNoRows) {
					return nil, lookupErr
				}
				snapshot, e = store.Cancel(ctx, p.SessionID, p.ItemID, p.Version)
				if e == nil && lookupErr == nil {
					_ = clearQueueInputMeta(q.workspace, p.SessionID, p.ItemID)
					if item.RequestID != nil {
						if err := clearQueueRequestContext(q.workspace, p.SessionID, *item.RequestID); err != nil {
							log.Printf("cancelled queue context cleanup deferred: session=%s error=%v", p.SessionID, err)
						}
					}
				}
			case "chat:queue:reorder":
				snapshot, e = store.Reorder(ctx, p.SessionID, *p.Revision, p.OrderedIDs)
			}
			var conflict *chatqueue.Conflict
			if errors.As(e, &conflict) {
				return queueAck("conflict", conflict.Snapshot, conflict.Message), nil
			}
			if e != nil {
				return nil, e
			}
			if event != "chat:queue:list" && broadcast != nil {
				if err := broadcast(ctx, "chat:queue:updated", p.SessionID, snapshot); err != nil {
					log.Printf("queue snapshot broadcast deferred: session=%s error=%v", p.SessionID, err)
				}
			}
			ack := queueAck("ok", snapshot, "")
			if event == "chat:append" || event == "chat:queue:resume" {
				if q.notify != nil {
					if err := q.notify(ctx, p.SessionID); err != nil {
						log.Printf("queue dispatch notification deferred: session=%s error=%v", p.SessionID, err)
					}
				}
				if event == "chat:append" && p.Options != nil {
					receipt, err := store.Prepared(ctx, p.SessionID, p.RequestID)
					if err != nil {
						return nil, err
					}
					receipt.Options = nil
					ack["delivery"] = receipt
				}
			}
			return ack, nil
		}
	}
	return handlers
}
func queueAck(status string, snapshot chatqueue.Snapshot, message string) map[string]any {
	v := map[string]any{"status": status, "session_id": snapshot.SessionID, "revision": snapshot.Revision, "paused": snapshot.Paused, "pause_reason": snapshot.PauseReason, "items": snapshot.Items}
	if message != "" {
		v["message"] = message
	}
	return v
}

func (q queueBusiness) enqueue(ctx context.Context, sid, message string, request *string, options json.RawMessage) (chatqueue.Snapshot, error) {
	snapshot, err := q.store.Enqueue(ctx, sid, message, request, options)
	if err != nil || request == nil {
		return snapshot, err
	}
	active, err := q.store.RequestActive(ctx, sid, *request)
	if err != nil {
		return snapshot, err
	}
	return snapshot, updateQueueRequestContext(q.workspace, sid, *request, active)
}

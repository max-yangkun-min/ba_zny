// Integration fixture for the public SDK. Uses real Go gateways and Redis protocol.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/redis/go-redis/v9"
)

func main() {
	mini, err := miniredis.Run()
	if err != nil {
		panic(err)
	}
	defer mini.Close()
	options := &redis.Options{Addr: mini.Addr(), PoolSize: 8}
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/internal/socket/connect":
			var input struct {
				Args struct {
					Value any `json:"value"`
				} `json:"args"`
			}
			_ = json.NewDecoder(r.Body).Decode(&input)
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "session": map[string]any{"registry_token": "fixture"}})
		case "/api/internal/socket/heartbeat":
			_ = json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "missing": []string{}})
		case "/api/internal/socket/call":
			_ = json.NewEncoder(w).Encode(map[string]any{})
		default:
			http.Error(w, "unexpected worker operation", 500)
		}
	}))
	defer worker.Close()
	var logicalAttempt atomic.Bool
	authenticate := func(_ context.Context, r *http.Request) (socketiogateway.Identity, error) {
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !strings.HasPrefix(token, "token-") {
			return socketiogateway.Identity{}, errors.New("invalid token")
		}
		id := strings.TrimSuffix(strings.TrimPrefix(token, "token-"), ":refreshed")
		if id == "startup" && r.URL.Path == "/api/app-channels/connect" && logicalAttempt.CompareAndSwap(false, true) {
			return socketiogateway.Identity{}, &auth.UpstreamError{Status: 503}
		}
		return socketiogateway.Identity{UserID: id, Username: id, Token: token}, nil
	}
	tools := apprpc.New(context.Background(), options, func(ctx context.Context, r *http.Request) (string, error) {
		id, err := authenticate(ctx, r)
		return id.UserID, err
	})
	defer tools.Close()
	caller := apprpc.New(context.Background(), options, nil)
	defer caller.Close()
	gateway, err := socketiogateway.New(context.Background(), options, []string{worker.URL}, []byte("fixture-channel-secret-32-characters"), authenticate, nil)
	if err != nil {
		panic(err)
	}
	defer gateway.Close()
	var calls atomic.Int64
	var blocked atomic.Int64
	var actions atomic.Int64
	var ticketRequests atomic.Int64
	var presentation atomic.Bool
	var userSockets sync.Map
	turn := map[string]any{"id": "fixture-turn", "turn_id": "fixture-turn", "sequence": 1, "loop_id": "root", "role": "assistant", "status": "completed", "blocks": []any{map[string]any{"type": "text", "content": "shared-channel-answer"}}, "tool_calls": []any{}, "model": nil, "usage": nil, "duration_ms": 0}
	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	queue := func(id string) map[string]any {
		return map[string]any{"status": "ok", "session_id": id, "revision": 1, "paused": false, "pause_reason": nil, "items": []any{}}
	}
	handler := func(ctx context.Context, id socketiogateway.Identity, args []any) (any, error) {
		payload, _ := args[0].(map[string]any)
		session, _ := payload["session_id"].(string)
		if session != "session-"+id.UserID {
			return map[string]any{"ok": false, "status": "error", "message": "access denied"}, nil
		}
		if payload["block"] == true {
			blocked.Add(1)
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-gate:
			}
		}
		calls.Add(1)
		return queue(session), nil
	}
	gateway.ConfigureBusiness(map[string]socketiogateway.BusinessHandler{
		"chat:queue:list": handler,
		"chat:send": func(_ context.Context, id socketiogateway.Identity, args []any) (any, error) {
			p, _ := args[0].(map[string]any)
			if p["session_id"] != "session-"+id.UserID {
				return nil, errors.New("access denied")
			}
			actions.Add(1)
			return map[string]any{"status": "ok"}, nil
		},
		"session:subscribe": func(ctx context.Context, id socketiogateway.Identity, args []any) (any, error) {
			p, _ := args[0].(map[string]any)
			if p["session_id"] != "session-"+id.UserID {
				return map[string]any{"ok": false, "message": "access denied"}, nil
			}
			userSockets.Store(id.UserID, id.SocketID)
			_ = gateway.EmitRoom(ctx, "fixture:event", id.SocketID, map[string]any{"user_id": id.UserID, "session_id": p["session_id"]})
			return map[string]any{"ok": true, "is_running": false}, nil
		},
		"session:unsubscribe": func(_ context.Context, _ socketiogateway.Identity, args []any) (any, error) {
			payload, _ := args[0].(map[string]any)
			if payload["fixture_fail"] == true {
				return nil, errors.New("fixture unsubscribe failure")
			}
			return map[string]bool{"ok": true}, nil
		},
	})
	mux := http.NewServeMux()
	var ticketAttempt atomic.Bool
	mux.HandleFunc("POST /api/app-channels", func(w http.ResponseWriter, r *http.Request) {
		ticketRequests.Add(1)
		if ticketAttempt.CompareAndSwap(false, true) {
			http.Error(w, "temporary fixture outage", 503)
			return
		}
		gateway.ApplicationTicket(w, r)
	})
	mux.Handle("GET /api/app-channels/connect", gateway.ApplicationHandler(tools))
	mux.Handle("/socket.io/", gateway.Handler())
	mux.Handle("/api/app-tools/connect", tools)
	mux.HandleFunc("/api/sessions/", func(w http.ResponseWriter, r *http.Request) {
		id, err := authenticate(r.Context(), r)
		if err != nil {
			http.Error(w, "unauthorized", 401)
			return
		}
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/sessions/"), "/")
		if parts[0] != "session-"+id.UserID {
			http.Error(w, "forbidden", 403)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if len(parts) == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{"session_id": parts[0], "status": "completed", "replay_state": nil})
			return
		}
		if parts[1] == "turn-commands" {
			_, _ = w.Write([]byte(`[]`))
			return
		}
		if parts[1] == "turn-index" {
			_, _ = w.Write([]byte(`{"items":[]}`))
			return
		}
		turns := []any{}
		if presentation.Load() && id.UserID == "user-0" {
			turns = append(turns, turn)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"turns": turns, "next_before": nil, "current_mode": "executing"})
	})
	mux.HandleFunc("/test/presentation", func(w http.ResponseWriter, r *http.Request) {
		sid, ok := userSockets.Load("user-0")
		if !ok {
			http.Error(w, "not subscribed", 409)
			return
		}
		presentation.Store(true)
		events := []any{
			map[string]any{"type": "loop:turn", "payload": map[string]any{"loop_name": "root", "turn_id": "fixture-turn"}},
			map[string]any{"type": "llm:content:delta", "payload": map[string]any{"loop_name": "root", "content": "shared-channel-answer"}},
			map[string]any{"type": "chat:end", "payload": map[string]any{"loop_name": "root", "status": "completed"}},
		}
		if err := gateway.EmitRoom(r.Context(), "turn:events", sid.(string), map[string]any{"session_id": "session-user-0", "events": events}); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("/test/call", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			User, Provider, Capability string
			Params                     any
		}
		_ = json.NewDecoder(r.Body).Decode(&input)
		var result any
		err := caller.Call(r.Context(), input.User, input.Provider, input.Capability, "tools/call", input.Params, &result)
		if err != nil {
			http.Error(w, err.Error(), 502)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
	mux.HandleFunc("/test/stats", func(w http.ResponseWriter, r *http.Request) {
		connections, users := gateway.ApplicationStats()
		rpc, providers := tools.ConnectionStats()
		_ = json.NewEncoder(w).Encode(map[string]any{"connections": connections, "users": users, "tool_connections": rpc, "providers": providers, "redis_connections": mini.CurrentConnectionCount(), "calls": calls.Load(), "blocked": blocked.Load(), "actions": actions.Load(), "ticket_requests": ticketRequests.Load()})
	})
	mux.HandleFunc("/test/release", func(w http.ResponseWriter, r *http.Request) { release(); w.WriteHeader(204) })
	mux.HandleFunc("/test/disconnect", func(w http.ResponseWriter, r *http.Request) {
		gateway.CloseApplicationConnections()
		w.WriteHeader(204)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	fmt.Println("http://" + listener.Addr().String())
	go server.Serve(listener)
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	<-stop
	gateway.Close()
	tools.Close()
	caller.Close()
	_ = server.Close()
}

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/config"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"github.com/redis/go-redis/v9"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	workspace := flag.String("workspace", "", "shared workspace path (default: same WORKSPACE_PATH resolution as the gateway)")
	redisURL := flag.String("redis-url", os.Getenv("BLADE_RUNNER_REDIS_URL"), "internal Redis URL")
	pluginURL := flag.String("plugin-gateway-url", "http://127.0.0.1:18021", "Go internal query and plugin gateway URL")
	flag.String("server-url", "", "deprecated; Python workers are resolved by the Go internal gateway")
	listen := flag.String("listen", "127.0.0.1:18122", "internal metrics and health address")
	pprofListen := flag.String("pprof-listen", "127.0.0.1:18123", "internal pprof address")
	// The start-up value is only a fallback for a failed configuration read; the
	// enforced limit comes from the administrator setting. Keep the default in
	// step with platformSessionLimitDefault so a failed read matches a fresh
	// deployment.
	userLimit := flag.Int("user-limit", 16, "fallback concurrent sessions per user when the configured limit cannot be read")
	flag.Parse()
	if *workspace == "" {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		*workspace = cfg.Workspace
	}
	if *redisURL == "" || *pluginURL == "" || *userLimit < 1 {
		return fmt.Errorf("--redis-url, --plugin-gateway-url, and positive --user-limit are required")
	}
	defer sandboxcluster.CloseConnections()
	if err := os.MkdirAll(*workspace, 0o755); err != nil {
		return err
	}
	key, err := serviceauth.LoadOrCreate(*workspace)
	if err != nil {
		return err
	}
	options, err := redis.ParseURL(*redisURL)
	if err != nil {
		return err
	}
	queue := runner.NewRedisClient(*options)
	defer queue.Client.Close()
	api, err := serverapi.NewGateway(*pluginURL, key)
	if err != nil {
		return err
	}
	queue.TouchSession = api.TouchSession
	var instanceID [12]byte
	if _, err := rand.Read(instanceID[:]); err != nil {
		return err
	}
	id := hex.EncodeToString(instanceID[:])
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	tracing, err := observability.NewTracing(context.Background())
	if err != nil {
		return fmt.Errorf("initialize runner tracing: %w", err)
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = tracing.Close(closeCtx)
	}()
	model := llm.New()
	model.Observe = api.RecordLLMAttempt
	engine := &loop.Engine{Redis: queue, Server: api, Model: model, Workspace: *workspace,
		Replay:     api,
		ServiceKey: key, RunnerID: id, UserLimit: *userLimit, Logger: logger, Tracing: tracing,
		UserLimitFor: func(userID string) int {
			// A failed read keeps the start-up limit: configuration must never be
			// able to block admission, and a stale value self-corrects on the next read.
			limit, err := api.SessionLimit(context.Background(), userID)
			if err != nil {
				logger.Warn("session limit lookup failed", "user_id", userID, "error", err)
				return 0
			}
			return limit
		},
		NewTools: func(ctx context.Context, spec serverapi.RunSpec, credential serverapi.Credential, env map[string]string) (loop.Tool, error) {
			return tools.New(ctx, spec, credential, env, api, key, *workspace)
		},
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	var draining atomic.Bool
	go func() { <-ctx.Done(); draining.Store(true); observability.SetDraining(true) }()
	mux := http.NewServeMux()
	mux.Handle("/metrics", observability.Handler())
	mux.HandleFunc("/live", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) {
		if draining.Load() {
			http.Error(w, "draining", http.StatusServiceUnavailable)
			return
		}
		pingCtx, cancel := context.WithTimeout(r.Context(), 500*time.Millisecond)
		defer cancel()
		if err := queue.Client.Ping(pingCtx).Err(); err != nil {
			http.Error(w, "redis unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	server := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	pprofMux := http.NewServeMux()
	pprofMux.HandleFunc("/debug/pprof/", pprof.Index)
	pprofMux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	pprofMux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	pprofMux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	pprofMux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	profiler := &http.Server{Addr: *pprofListen, Handler: pprofMux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("health listener failed", "error", err)
			stop()
		}
	}()
	go func() {
		if err := profiler.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("pprof listener failed", "error", err)
			stop()
		}
	}()
	err = engine.Serve(ctx)
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = server.Shutdown(shutdown)
	_ = profiler.Shutdown(shutdown)
	return err
}

// Command lite runs the lite chat runtime.
//
// It is a separate process from “ba runner“ on purpose. A lite session has an
// execution loop, a queue and files, but no container, no plugin dispatch, no
// port proxy and no transfer relay. Those are the parts of the sandbox runtime
// that carry per-process state and heavy dependencies, and keeping them out of
// this binary is what makes the process small and its instances disposable.
//
// What is shared with the sandbox runtime is shared as packages, not copied:
// the redis queue, the consumer and the execution loop are the same code, so a
// fix to history writes or compaction applies here too.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/config"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/filestore"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/lite"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
	"github.com/redis/go-redis/v9"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	workspace := flag.String("workspace", "", "shared workspace path (default: same resolution as the gateway)")
	redisURL := flag.String("redis-url", os.Getenv("BLADE_RUNNER_REDIS_URL"), "internal Redis URL")
	serverURL := flag.String("server-url", os.Getenv("BLADE_LITE_SERVER_URL"), "Python service URL for the two lite endpoints")
	listen := flag.String("listen", "127.0.0.1:18124", "health and metrics address")
	stream := flag.String("stream", "runs:pending:lite", "run stream this instance consumes")
	pprofListen := flag.String("pprof-listen", "", "internal pprof address (empty disables it)")
	filesRoot := flag.String("files-root", "", "root holding one directory per user id (default: userhome resolver default)")
	osURL := flag.String("os-url", os.Getenv("BLADE_SERVICE_OS_URL"), "Blade OS service URL used to resolve user ids")
	osToken := flag.String("os-token", os.Getenv("BLADE_OS_SERVICE_TOKEN"), "Blade OS service token")
	userLimit := flag.Int("user-limit", 16, "fallback concurrent sessions per user")
	flag.Parse()

	if *workspace == "" {
		configuration, err := config.Load()
		if err != nil {
			return err
		}
		*workspace = configuration.Workspace
	}
	if *redisURL == "" {
		return errors.New("--redis-url or BLADE_RUNNER_REDIS_URL is required")
	}
	if strings.TrimSpace(*serverURL) == "" {
		return errors.New("--server-url or BLADE_LITE_SERVER_URL is required")
	}
	if *userLimit < 1 {
		return errors.New("--user-limit must be positive")
	}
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
	// A lite instance consumes its own stream. Sharing the sandbox stream would
	// let either process claim work it cannot finish, and a claimed run that
	// fails is far more expensive than a queue nobody reads.
	queue.PendingRuns = *stream
	defer queue.Client.Close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	configuration, err := config.Load()
	if err != nil {
		return err
	}
	database, err := db.Open(ctx, db.Options{Workspace: *workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return err
	}
	defer database.Close()
	driver := sessions.SQLite
	if strings.HasPrefix(strings.TrimSpace(configuration.DatabaseURL), "postgres") {
		driver = sessions.PostgreSQL
	}
	reader := sessions.NewReader(database, driver)

	server, err := lite.NewServer(reader, *serverURL, key)
	if err != nil {
		return err
	}
	gatewayURL := strings.TrimSpace(os.Getenv("BLADE_PLUGIN_GATEWAY_URL"))
	if gatewayURL == "" {
		gatewayURL = "http://127.0.0.1:18021"
	}
	server.GatewayURL = gatewayURL

	// Files are served in this process. A lite session's only storage dependency
	// is the user's directory, and putting an HTTP hop in front of it would add a
	// round trip to every read and a second thing to deploy. Deployments that
	// share the mount through a separate service set BLADE_FILE_SERVICE_URL
	// instead, and both paths satisfy the same interface.
	if err := configureFiles(*filesRoot, *workspace, *osURL, *osToken); err != nil {
		return err
	}

	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	tracing, err := observability.NewTracing(context.Background())
	if err != nil {
		return fmt.Errorf("initialize tracing: %w", err)
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = tracing.Close(closeCtx)
	}()

	// The tool dispatcher is the same one the sandbox runtime uses. Its command
	// tools are unreachable here for two reasons that do not rely on each other:
	// the server does not send their schemas, and the environment refuses to
	// execute. A single guard would be enough until someone re-adds a schema.
	model := llm.New()
	// Report every model call so the admin console can show generation speed and
	// token usage for lite sessions. The sandbox runner has always done this; a
	// lite session was the one runtime whose calls never reached
	// llm_call_metrics, which is why its per-minute rate showed as —.
	//
	// The report goes to the gateway, not to the Python endpoints --server-url
	// points at, so the prefix is stripped back to the gateway root. A failure to
	// build this client must not stop the runner: without it a lite session still
	// runs, it just has no metrics.
	if gateway, gwErr := serverapi.NewGateway(gatewayRoot(*serverURL), key); gwErr != nil {
		logger.Warn("llm metrics disabled", "reason", gwErr)
	} else {
		model.Observe = gateway.RecordLLMAttempt
	}
	engine := &loop.Engine{
		Redis:      queue,
		Server:     server,
		Model:      model,
		Workspace:  *workspace,
		RunnerID:   runnerID(),
		UserLimit:  *userLimit,
		Logger:     logger,
		Tracing:    tracing,
		ServiceKey: key,
		NewTools: func(ctx context.Context, spec serverapi.RunSpec, credential serverapi.Credential, env map[string]string) (loop.Tool, error) {
			return tools.New(ctx, spec, credential, env, nil, key, *workspace)
		},
	}

	mux := http.NewServeMux()
	mux.Handle("/metrics", observability.Handler())
	mux.HandleFunc("/live", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) {
		// Readiness is "redis answers", because the queue is the only thing a
		// lite instance cannot work without. The Python service and the file
		// service are checked per request instead: taking an instance out of
		// rotation would not fix either of them.
		pingCtx, cancel := context.WithTimeout(r.Context(), 500*time.Millisecond)
		defer cancel()
		if err := queue.Client.Ping(pingCtx).Err(); err != nil {
			http.Error(w, "redis unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	httpServer := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("health listener failed", "error", err)
			stop()
		}
	}()

	if *pprofListen != "" {
		// A run loop that stops making progress is otherwise invisible: the
		// process stays healthy from the outside while a claimed run never
		// finishes. The goroutine dump is what says where it stopped.
		profiler := &http.Server{Addr: *pprofListen, Handler: pprofMux(), ReadHeaderTimeout: 5 * time.Second}
		go func() {
			if err := profiler.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				logger.Error("pprof listener failed", "error", err)
			}
		}()
		defer func() {
			shutdown, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = profiler.Shutdown(shutdown)
		}()
	}
	logger.Info("lite runtime starting", "workspace", *workspace, "server", *serverURL)
	err = engine.Serve(ctx)
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdown)
	return err
}

// pprofMux exposes the standard runtime profiles on the internal listener.
func pprofMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/goroutine", pprof.Handler("goroutine").ServeHTTP)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	return mux
}

// configureFiles points the execution environment at in-process storage.
//
// The resolver is the same one the gateway uses, so a lite session and a
// sandbox session resolve a user to the same directory; only how the bytes are
// read differs.
func configureFiles(filesRoot, workspace, osURL, osToken string) error {
	if strings.TrimSpace(os.Getenv("BLADE_FILE_SERVICE_URL")) != "" {
		// A separate file service is configured; leave the remote path in place.
		return nil
	}
	resolver, err := userhome.New(userhome.Options{
		FilesRoot: filesRoot, Workspace: workspace,
		OSBaseURL: osURL, OSServiceToken: osToken,
	})
	if err != nil {
		return err
	}
	execution.LiteFiles = func(userID string) (execution.Files, error) {
		home, err := resolver.Home(context.Background(), userID)
		if err != nil {
			return nil, err
		}
		return filestore.NewStore(home)
	}
	return nil
}

// gatewayRoot turns the Python service URL into the gateway root.
//
// --server-url carries the runner/python prefix that the two lite endpoints need,
// but llm-attempt is served from the gateway root, so the suffix has to come off.
// A URL without the suffix is returned unchanged.
func gatewayRoot(serverURL string) string {
	return strings.TrimSuffix(strings.TrimRight(serverURL, "/"), serverapi.GatewayPythonPrefix)
}

// runnerID identifies this process in the redis consumer group. It must differ
// between instances for claims to be attributable, and it does not need to be
// stable across restarts because pending entries are reclaimed by idle time.
func runnerID() string {
	host, err := os.Hostname()
	if err != nil {
		host = "unknown"
	}
	return fmt.Sprintf("lite-%s-%d-%d", host, os.Getpid(), time.Now().UnixNano())
}

var _ = net.JoinHostPort

package server

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/config"
	"github.com/blade-hq/blade-agent/ba/internal/db"
)

type notFound struct {
	Error string `json:"error"`
}

// routes is the single source of truth for Go-owned paths. Stage 0-2 keeps it
// empty; each later migration adds a route here and gets both dispatch and
// nginx configuration from the same definition.
type route struct {
	path    string
	methods []string
	handler http.Handler
}

var routes = []route{}

func ownsRoute(r *http.Request) bool {
	for _, candidate := range routes {
		if candidate.path != r.URL.Path {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				return true
			}
		}
	}
	return false
}

func goHandler(r *http.Request) http.Handler {
	for _, candidate := range routes {
		if candidate.path != r.URL.Path {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				return candidate.handler
			}
		}
	}
	return nil
}

func router(fallback *httputil.ReverseProxy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fallback != nil && !ownsRoute(r) {
			fallback.ServeHTTP(w, r)
			return
		}
		if handler := goHandler(r); handler != nil {
			handler.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
	})
}

func Run(args []string) error {
	fs := flag.NewFlagSet("ba serve", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:18021", "listen address")
	fallbackURL := fs.String("dev-fallback", "", "development-only upstream URL")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *listen == "" {
		return errors.New("--listen must not be empty")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT)
	defer stop()
	configuration, err := config.Load()
	if err != nil {
		return fmt.Errorf("load configuration: %w", err)
	}
	database, err := db.Open(ctx, db.Options{Workspace: configuration.Workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return fmt.Errorf("open database %s: %w", db.RedactURL(configuration.DatabaseURL), err)
	}
	defer database.Close()
	var fallback *httputil.ReverseProxy
	if *fallbackURL != "" {
		u, err := url.Parse(*fallbackURL)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return fmt.Errorf("invalid --dev-fallback URL: %q", *fallbackURL)
		}
		fallback = httputil.NewSingleHostReverseProxy(u)
	}
	srv := &http.Server{Addr: *listen, Handler: router(fallback), ReadHeaderTimeout: 10 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func GenerateRoutes(args []string) error {
	fs := flag.NewFlagSet("ba routes", flag.ContinueOnError)
	nginx := fs.Bool("nginx", false, "emit nginx route include")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*nginx {
		return errors.New("only --nginx is supported")
	}
	for _, route := range routes {
		if _, err := fmt.Fprintf(os.Stdout, "location = %s {\n", route.path); err != nil {
			return err
		}
		for _, method := range route.methods {
			if _, err := fmt.Fprintf(os.Stdout, "    if ($request_method = %s) { proxy_pass http://blade_agent_go; }\n", method); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintln(os.Stdout, "    proxy_pass http://blade_agent_uvicorn; include /etc/nginx/blade-agent-proxy.conf;\n}"); err != nil {
			return err
		}
	}
	return nil
}

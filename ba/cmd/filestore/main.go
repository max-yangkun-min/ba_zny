// Command filestore serves the lite chat runtime's file operations.
//
// It is a separate process on purpose. The lite runtime must stay small and
// hold no per-user state, and a file mount that stalls (NFS revoking a
// delegation, an export going away) must not stall the process that also runs
// conversations. Keeping the mount behind an RPC turns a possibly unbounded
// filesystem wait into one request with a timeout.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/filestore"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	listen := flag.String("listen", "127.0.0.1:18200", "file service listen address")
	filesRoot := flag.String("files-root", "", "root holding one directory per user id (default: userhome resolver default)")
	workspace := flag.String("workspace", "", "local workspace used when no Blade OS is configured")
	osURL := flag.String("os-url", os.Getenv("BLADE_SERVICE_OS_URL"), "Blade OS service URL used to resolve user ids")
	osToken := flag.String("os-token", os.Getenv("BLADE_OS_SERVICE_TOKEN"), "Blade OS service token")
	token := flag.String("service-token", os.Getenv("BLADE_FILESTORE_SERVICE_TOKEN"), "required bearer token for callers")
	readLimit := flag.Int64("read-limit", 0, "service-side read limit in bytes (0 means the caller decides)")
	timeout := flag.Duration("timeout", 20*time.Second, "per-request timeout")
	flag.Parse()

	if *token == "" {
		// The service trusts X-Blade-User for identity. Without a token any
		// addressable client could read any user's files, so refuse to start
		// rather than run the boundary open.
		return errors.New("--service-token (or BLADE_FILESTORE_SERVICE_TOKEN) is required")
	}

	resolver, err := userhome.New(userhome.Options{
		FilesRoot:      *filesRoot,
		Workspace:      *workspace,
		OSBaseURL:      *osURL,
		OSServiceToken: *osToken,
	})
	if err != nil {
		return err
	}

	handler := &filestore.Handler{
		Token:     *token,
		ReadLimit: *readLimit,
		Timeout:   *timeout,
		Root: func(userID string) (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			return resolver.Home(ctx, userID)
		},
	}

	mux := http.NewServeMux()
	mux.Handle("/v1/files", handler)
	mux.HandleFunc("/live", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) {
		// Readiness is "the mount answers", not "the process is up". A pod
		// whose NFS export is gone should be taken out of rotation, not left
		// answering every request with unavailable until someone notices.
		if *filesRoot == "" && !resolver.UsesBladeOS() {
			w.WriteHeader(http.StatusOK)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if _, err := resolver.Home(ctx, "0"); err != nil {
			http.Error(w, "file root is unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})

	server := &http.Server{Addr: *listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	slog.Info("file service listening", "addr", *listen, "files_root", resolver.FilesRoot, "blade_os", resolver.UsesBladeOS())
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

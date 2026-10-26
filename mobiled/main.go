// Command blade-mobiled is the tunnel service that runs inside a user's sandbox.
//
// Its job is to make a phone reachable as a normal adb device inside the
// container: the phone dials out to the backend, the backend forwards the byte
// stream here, and this process republishes it on a loopback port that adb can
// use. On top of that it hosts the screen pipeline (scrcpy-server over adb +
// WebRTC out) and the WHEP signalling the browser panel talks to.
//
// Two entry points share the same hub:
//
//	POST /tunnel       WebSocket upgrade, the production path (backend forwards)
//	GET  /tunnel/dial  informational; a direct TCP dial is done by `-dial`
//
// Everything else is the small control surface the backend proxies to:
//
//	GET  /healthz
//	GET  /devices
//	GET  /device/status?device=<serial>
//	POST /whep?device=<serial>
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/mobiled/internal/adbwiring"
	"github.com/blade-hq/blade-agent/mobiled/internal/capture"
	"github.com/blade-hq/blade-agent/mobiled/internal/phonesvc"
	"github.com/blade-hq/blade-agent/mobiled/internal/websocketbin"
)

func main() {
	var (
		listenAddr  = flag.String("listen", "127.0.0.1:6410", "HTTP/WebSocket listen address (loopback only)")
		tokenFile   = flag.String("token-file", "/tmp/blade-mobiled.token", "file holding the service token presented by the backend")
		tokenFlag   = flag.String("token", "", "service token; overrides -token-file (local development only)")
		serverPath  = flag.String("scrcpy-server", "", "host path of scrcpy-server; defaults to $SCRCPY_SERVER or the image path")
		maxSize     = flag.Int("max-size", 1280, "scrcpy max_size, longest edge in px")
		maxFPS      = flag.Int("max-fps", 30, "scrcpy max_fps")
		bitrateMbps = flag.Int("bitrate", 4, "scrcpy video bit rate in Mbps")
		udpMin      = flag.Uint("udp-min", 40000, "ICE UDP port range start")
		udpMax      = flag.Uint("udp-max", 40100, "ICE UDP port range end")
	)
	flag.Parse()

	token, err := resolveToken(*tokenFlag, *tokenFile)
	if err != nil {
		log.Fatalf("blade-mobiled: %v", err)
	}
	if token == "" {
		log.Fatalf("blade-mobiled: empty service token; the tunnel would accept anything")
	}

	// Fail loudly here rather than on the first viewer: without adb nothing in
	// this process can work, and the failure would otherwise surface as an
	// unexplained "device not found".
	if err := adbwiring.EnsureServer(); err != nil {
		log.Printf("blade-mobiled: warning: %v (adb shell commands will fail)", err)
	}
	server, err := capture.ServerPath(*serverPath)
	if err != nil {
		log.Printf("blade-mobiled: warning: %v (screen preview will fail)", err)
	}
	if server != "" {
		// Surface which binary the pipeline will push; it is the only version
		// input in the whole process.
		log.Printf("blade-mobiled: scrcpy-server at %s (version %s)", server, capture.DefaultScrcpyVersion)
	}

	svc := phonesvc.New(phonesvc.Options{
		Token:       token,
		ServerPath:  server,
		MaxSize:     *maxSize,
		MaxFPS:      *maxFPS,
		BitrateMbps: *bitrateMbps,
		UDPPortMin:  uint16(*udpMin),
		UDPPortMax:  uint16(*udpMax),
	})
	defer svc.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/tunnel", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r, token) {
			http.Error(w, "bad token", http.StatusUnauthorized)
			return
		}
		conn, err := websocketbin.Upgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("blade-mobiled: upgrade: %v", err)
			return
		}
		go websocketbin.Serve(conn, svc.Hub())
	})
	mux.Handle("/", svc.Routes())

	srv := &http.Server{
		Addr:              *listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		log.Fatalf("blade-mobiled: listen %s: %v", *listenAddr, err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		log.Printf("blade-mobiled: listening on %s", *listenAddr)
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("blade-mobiled: serve: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("blade-mobiled: shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

// resolveToken reads the service token from the flag or the token file.
//
// A file rather than a command-line argument in production: the token is a
// credential, and process arguments are readable from /proc by every other
// process in the container.
func resolveToken(flagValue, path string) (string, error) {
	if v := strings.TrimSpace(flagValue); v != "" {
		return v, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", fmt.Errorf("service token missing: neither -token nor %s", path)
		}
		return "", err
	}
	return strings.TrimSpace(string(data)), nil
}

// authorized checks the backend's bearer token.
func authorized(r *http.Request, token string) bool {
	header := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if !strings.HasPrefix(header, prefix) {
		// The backend may also use the sandbox-internal header the browserd
		// mirror uses; accept it so one convention serves both services.
		header = "Bearer " + r.Header.Get("X-Mobiled-Token")
	}
	presented := strings.TrimSpace(strings.TrimPrefix(header, prefix))
	if len(presented) != len(token) {
		return false
	}
	var diff byte
	for i := 0; i < len(presented); i++ {
		diff |= presented[i] ^ token[i]
	}
	return diff == 0
}

package main

import (
	"context"
	"encoding/base64"
	"flag"
	"github.com/blade-hq/blade-agent/ba/internal/pluginhost"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) > 3 && os.Args[1] == "--child" {
		if err := pluginhost.Child(os.Args[2], os.Args[3], os.Args[4:]); err != nil {
			os.Exit(1)
		}
		return
	}
	root := flag.String("data", "/var/lib/blade-plugin-host", "persistent host data")
	control := flag.String("control", "/app/data/plugin-control", "read-only trust volume")
	gateway := flag.String("gateway", pluginhost.GatewayAddress, "gateway narrow control listener")
	listen := flag.String("listen", ":18225", "host listener")
	health := flag.Bool("health", false, "check authenticated control channels")
	flag.Parse()
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	var pub, token []byte
	for {
		var err error
		pub, err = os.ReadFile(filepath.Join(*control, "gateway.pub"))
		if err == nil {
			token, err = os.ReadFile(filepath.Join(*control, "host.token"))
		}
		if err == nil {
			break
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}
	if *health {
		client := &http.Client{Timeout: 2 * time.Second}
		for _, endpoint := range []string{"http://127.0.0.1:18225/status", *gateway + "/desired"} {
			request, _ := http.NewRequest("GET", endpoint, nil)
			request.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(token))
			response, e := client.Do(request)
			if e != nil {
				os.Exit(1)
			}
			_, _ = io.Copy(io.Discard, response.Body)
			response.Body.Close()
			if response.StatusCode != 200 {
				os.Exit(1)
			}
		}
		return
	}
	h, err := pluginhost.New(*root, *gateway, base64.RawURLEncoding.EncodeToString(token), pub)
	if err != nil {
		log.Fatal(err)
	}
	done := make(chan struct{})
	go func() { h.Run(ctx); close(done) }()
	server := &http.Server{Addr: *listen, Handler: h, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second}
	go func() {
		<-ctx.Done()
		shutdown, stop := context.WithTimeout(context.Background(), 40*time.Second)
		defer stop()
		_ = server.Shutdown(shutdown)
	}()
	if err = server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		cancel()
	}
	<-done
}

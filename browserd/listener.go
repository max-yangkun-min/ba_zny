package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
)

// The socket option is injected by BSS; it replaces TCP rather than adding a
// second listener. HTTP, WebSocket and browser authentication stay unchanged.
func browserListener(address, socket string) (net.Listener, error) {
	if socket == "" {
		return net.Listen("tcp", address)
	}
	if !filepath.IsAbs(socket) || (runtime.GOOS == "linux" && len(socket) > 100) {
		return nil, fmt.Errorf("invalid browser socket path")
	}
	if err := os.MkdirAll(filepath.Dir(socket), 0700); err != nil {
		return nil, err
	}
	if info, err := os.Lstat(socket); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("browser socket path is not a socket")
		}
		conn, dialErr := net.DialTimeout("unix", socket, 200*time.Millisecond)
		if dialErr == nil {
			conn.Close()
			return nil, fmt.Errorf("browser socket is already in use")
		}
		if !errors.Is(dialErr, syscall.ECONNREFUSED) {
			return nil, fmt.Errorf("probe browser socket: %w", dialErr)
		}
		// Never replace a regular file, symlink, or a different socket that
		// appeared while the stale listener was being checked.
		current, statErr := os.Lstat(socket)
		if statErr != nil || !os.SameFile(info, current) {
			return nil, fmt.Errorf("browser socket changed during startup")
		}
		if err := os.Remove(socket); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(socket, 0600); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}

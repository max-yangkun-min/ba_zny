// Package adbwiring points the container's adb client at a tunnel port.
//
// A hub listener is not a device as far as adb is concerned: it is just a TCP
// port that speaks adbd. Something has to tell adb about it, otherwise the
// first `adb shell` on a freshly tunnelled phone fails with "device not found"
// while the tunnel is perfectly healthy.
//
// This mirrors the prototype's gateway/adbattach.go. It is kept in its own
// package because both the device lifecycle (hub callbacks) and the status
// probes need the same two operations.
package adbwiring

import (
	"context"
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
)

// Connect makes adb aware of a tunnel address.
func Connect(addr string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	out, err := exec.CommandContext(ctx, "adb", "connect", addr).CombinedOutput()
	msg := strings.TrimSpace(string(out))
	if err != nil {
		return fmt.Errorf("adb connect %s: %w: %s", addr, err, msg)
	}
	// Some adb versions report failures on stdout with exit status 0.
	if strings.Contains(msg, "failed") || strings.Contains(msg, "cannot") {
		return fmt.Errorf("adb connect %s: %s", addr, msg)
	}
	log.Printf("adb: attached %s", addr)
	return nil
}

// Disconnect removes a tunnel address from adb.
//
// Leaving the entry behind accumulates offline devices, and a later reconnect
// may land on a different port, so the old address would linger as a phantom.
func Disconnect(addr string) {
	if addr == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if out, err := exec.CommandContext(ctx, "adb", "disconnect", addr).CombinedOutput(); err != nil {
		log.Printf("adb: detach %s failed: %v: %s", addr, err, strings.TrimSpace(string(out)))
		return
	}
	log.Printf("adb: detached %s", addr)
}

// EnsureServer makes sure the adb server inside the container is running.
//
// `adb connect` starts it on demand, but doing it explicitly gives a clear log
// line when the image lacks platform-tools, which is the failure mode that
// otherwise shows up as a bare "exec: adb: executable file not found".
func EnsureServer() error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "adb", "start-server").CombinedOutput()
	if err != nil {
		return fmt.Errorf("adb start-server: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// Present reports whether adb currently lists addr as a usable device.
//
// 这跟 hub 自己"认不认识这台手机"是两件事：hub 只知道隧道通没通，而用户能
// 执行 adb shell 的前提是 **adb server 也把这台设备认成了 device**。两者之间
// 还隔着一次认证和一次连接，任何一步失败都只有 adb 自己知道。
//
// 返回 false 不等于出错：adb 可能还没跑起来（镜像里没有 adb 客户端），
// 那种情况下用户看到的是"沙盒 adb 未就绪"，比笼统的"设备离线"更能指向问题。
func Present(addr string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	out, err := exec.CommandContext(ctx, "adb", "devices").CombinedOutput()
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == addr && fields[1] == "device" {
			return true
		}
	}
	return false
}

VERSION ?= dev
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
LDFLAGS := -s -w

.PHONY: staticlint build build-all test fmt lint clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade-appmirrord .
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/computer ./cmd/computer

# 为本机架构交叉编译沙盒用的 Linux 静态二进制（产物 dist/blade-appmirrord、
# dist/computer，供后端注入沙盒；computer 同时进沙盒 PATH 供 agent 直接调用）。
build-all:
	@case "$$(uname -m)" in arm64|aarch64) goarch=arm64 ;; *) goarch=amd64 ;; esac; \
	GOOS=linux GOARCH=$$goarch CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade-appmirrord .; \
	GOOS=linux GOARCH=$$goarch CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/computer ./cmd/computer

# appmirrord 核心是单 actor + channel 串行化的并发状态机，这个模块历史上
# 好几处竞态（shutdownGuard 等）只有 -race 能稳定抓到，跟 browserd/blade-cli
# 的 test 目标（无 -race）刻意不同，不要为了和别的模块保持一致而去掉。
test:
	go test -race ./...

fmt:
	go fmt ./...

lint:
	go vet ./...

clean:
	rm -rf dist/

# Slow static analysis runs locally and in the weekly workflow, never in PR CI.
staticlint:
	staticcheck ./...
	../scripts/check_go_deadcode.sh linux: darwin:

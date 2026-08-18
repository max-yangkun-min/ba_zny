VERSION ?= dev
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
LDFLAGS := -s -w

.PHONY: build build-all test fmt lint clean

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

test:
	go test ./...

fmt:
	go fmt ./...

lint:
	go vet ./...

clean:
	rm -rf dist/

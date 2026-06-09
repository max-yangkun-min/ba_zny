VERSION ?= dev
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
LDFLAGS := -s -w \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Version=$(VERSION) \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Commit=$(COMMIT)

.PHONY: build build-all test fmt lint clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

# 为本机架构交叉编译沙盒用的 Linux 二进制（产物 dist/blade，供后端注入沙盒）。
build-all:
	@case "$$(uname -m)" in arm64|aarch64) goarch=arm64 ;; *) goarch=amd64 ;; esac; \
	GOOS=linux GOARCH=$$goarch CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

test:
	go test ./...

fmt:
	go fmt ./...

lint:
	go vet ./...

clean:
	rm -rf dist/

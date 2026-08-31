VERSION ?= dev
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
LDFLAGS := -s -w \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Version=$(VERSION) \
	-X github.com/so2liu/blade-agent/cli/internal/daemon.Version=$(VERSION) \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Commit=$(COMMIT) \
	-X github.com/so2liu/blade-agent/cli/internal/daemon.Commit=$(COMMIT)

.PHONY: build build-all build-daemon print-ldflags test fmt lint clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

print-ldflags:
	@printf '%s\n' '$(LDFLAGS)'

# 为本机架构交叉编译沙盒用的 Linux 二进制（产物 dist/blade，供后端注入沙盒）。
build-all:
	@case "$$(uname -m)" in arm64|aarch64) goarch=arm64 ;; *) goarch=amd64 ;; esac; \
	GOOS=linux GOARCH=$$goarch CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

# 编译所有平台的 daemon 二进制，供前端下载
build-daemon:
	CGO_ENABLED=1 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/darwin-arm64/blade .
	CGO_ENABLED=1 GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/darwin-amd64/blade .
	CGO_ENABLED=0 GOOS=linux  GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/linux-arm64/blade .
	CGO_ENABLED=0 GOOS=linux  GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/linux-amd64/blade .
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/windows-amd64/blade.exe .
	CGO_ENABLED=0 GOOS=windows GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o dist/windows-arm64/blade.exe .
	@echo "built all daemon binaries:"
	@find dist -name 'blade*' -not -path 'dist/blade' | sort

test:
	go test ./...

fmt:
	go fmt ./...

lint:
	go vet ./...

clean:
	rm -rf dist/

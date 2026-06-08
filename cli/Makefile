VERSION ?= dev
COMMIT  := $(shell git rev-parse --short HEAD 2>/dev/null || echo unknown)
LDFLAGS := -s -w \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Version=$(VERSION) \
	-X github.com/so2liu/blade-agent/cli/internal/cmd.Commit=$(COMMIT)

.PHONY: build build-linux-amd64 build-linux-arm64 build-all test fmt lint clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

build-linux-amd64:
	GOOS=linux GOARCH=amd64 CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

build-linux-arm64:
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 \
		go build -trimpath -ldflags "$(LDFLAGS)" -o dist/blade .

build-all:
	@case "$$(uname -m)" in \
		arm64|aarch64) $(MAKE) build-linux-arm64 ;; \
		*) $(MAKE) build-linux-amd64 ;; \
	esac

test:
	go test ./...

fmt:
	go fmt ./...

lint:
	go vet ./...

clean:
	rm -rf dist/

VERSION ?= dev
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build test lint fmt clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/ba ./cmd/ba

test:
	go test ./...

lint:
	go vet ./...

fmt:
	go fmt ./...

clean:
	rm -rf dist/

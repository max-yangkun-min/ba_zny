VERSION ?= dev
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build test lint fmt routes clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/ba ./cmd/ba

test:
	go test ./...
	go test -tags blade_dev ./internal/license

lint:
	go vet ./...

routes:
	go run ./cmd/ba routes --nginx > ../docker/runtime/blade-agent-go-routes.conf
	go run ./cmd/ba routes --nginx-map > ../docker/runtime/blade-agent-go-route-maps.conf

fmt:
	go fmt ./...

clean:
	rm -rf dist/

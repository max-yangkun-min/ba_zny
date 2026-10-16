VERSION ?= dev
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: staticlint build test acceptance lint fmt routes clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/ba ./cmd/ba

test:
	go test ./...
	go test -tags blade_dev ./internal/license

acceptance:
	go test -tags acceptance -timeout 900s -count=1 -v ./internal/server/ -run 'TestAcceptance|TestCapacity'

lint:
	go vet ./...

routes:
	go run ./cmd/ba routes --nginx > ../docker/runtime/blade-agent-go-routes.conf
	go run ./cmd/ba routes --nginx-map > ../docker/runtime/blade-agent-go-route-maps.conf

fmt:
	go fmt ./...

clean:
	rm -rf dist/

staticlint:
	GOOS=linux staticcheck -tags acceptance ./...
	GOOS=linux staticcheck -tags acceptance,blade_dev ./...
	../scripts/check_go_deadcode.sh linux: linux:acceptance linux:blade_dev darwin: windows:

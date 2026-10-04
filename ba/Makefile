VERSION ?= dev
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: staticlint build test acceptance lint fmt routes clean

build:
	go build -trimpath -ldflags "$(LDFLAGS)" -o dist/ba ./cmd/ba

test:
	go test ./...
	go test -tags blade_dev ./internal/license

# A6 (#2467) 验收：热请求跑满 60 秒，中央撤销要等缓存到期，不进默认 go test。
# PostgreSQL 用例需要 BLADE_TEST_POSTGRES_URL，未设置时自动跳过。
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

# Slow static analysis runs locally and in the weekly workflow, never in PR CI.
staticlint:
	GOOS=linux staticcheck -tags acceptance ./...
	GOOS=linux staticcheck -tags acceptance,blade_dev ./...
	../scripts/check_go_deadcode.sh linux: linux:acceptance linux:blade_dev darwin: windows:

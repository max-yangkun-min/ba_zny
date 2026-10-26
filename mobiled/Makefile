ARCH ?= $(shell go env GOARCH)

.PHONY: build build-all test

# Host build, for local development against a device attached to this machine.
build:
	go build -o dist/blade-mobiled .

# Static Linux binary for the sandbox image. Same mechanism as browserd: the
# artifact ships inside the backend image and is injected into each container.
build-all:
	CGO_ENABLED=0 GOOS=linux GOARCH=$(ARCH) \
		go build -trimpath -ldflags "-s -w" -o dist/blade-mobiled .

test:
	go test ./...

#!/bin/sh
set -eu
# protoc 3.21.12; protoc-gen-go v1.36.8; protoc-gen-go-grpc v1.5.1.
protoc --proto_path=. --go_out=. --go_opt=paths=source_relative --go-grpc_out=. --go-grpc_opt=paths=source_relative capability.proto

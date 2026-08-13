#!/usr/bin/env bash
set -euo pipefail

output_dir="$(pwd)"

cd builtin/clis/blade-cli
make build-daemon
go build -trimpath -ldflags "$(make -s print-ldflags)" -o "${output_dir}/blade" .

cd ..
cp cli/dist/darwin-arm64/blade ./

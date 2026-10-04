#!/usr/bin/env bash
# Run from a Go module. Only functions unreachable in every configuration fail.
set -euo pipefail
if (($# == 0)); then
  echo 'usage: check_go_deadcode.sh GOOS:tags ...' >&2
  exit 2
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
index=0
for config in "$@"; do
  platform=${config%%:*}
  tags=${config#*:}
  args=(-f '{{range .Funcs}}{{printf "%s.%s\n" $.Path .Name}}{{end}}')
  # CLI test sources use Unix-only process APIs.
  if [[ "$platform" != windows ]]; then args+=(-test); fi
  if [[ -n "$tags" ]]; then args+=(-tags "$tags"); fi
  GOOS="$platform" deadcode "${args[@]}" ./... > "$scratch/raw"
  LC_ALL=C sort -u "$scratch/raw" > "$scratch/current"
  if ((index == 0)); then
    cp "$scratch/current" "$scratch/common"
  else
    LC_ALL=C comm -12 "$scratch/common" "$scratch/current" > "$scratch/next"
    mv "$scratch/next" "$scratch/common"
  fi
  index=$((index + 1))
done
if [[ -s "$scratch/common" ]]; then
  echo 'Functions unreachable in every configuration:' >&2
  cat "$scratch/common" >&2
  exit 1
fi

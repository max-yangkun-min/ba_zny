#!/usr/bin/env bash
set -euo pipefail

cd web/apps/web
resources=(fonts images asr tailwindcss.js)
for resource in "${resources[@]}"; do
    diff -qr "dist/$resource" "dist-legacy/$resource"
done
for resource in "${resources[@]}"; do
    rm -r -- "dist-legacy/$resource"
done

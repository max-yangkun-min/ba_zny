#!/usr/bin/env bash
set -u

if [[ -n "${BLADE_AGENT_HEALTHCHECK_URL:-}" ]]; then
    exec curl --fail --silent --show-error "$BLADE_AGENT_HEALTHCHECK_URL" >/dev/null
fi

public_port="${BLADE_AGENT_PORT:-8020}"
exec curl --fail --silent --show-error \
    "http://127.0.0.1:$public_port/api/health" >/dev/null

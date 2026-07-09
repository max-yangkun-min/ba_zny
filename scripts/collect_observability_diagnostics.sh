#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8020}"
OUTPUT_DIR="${OUTPUT_DIR:-./diagnostics}"
SERVER_LOG_PATH="${SERVER_LOG_PATH:-./logs/server.log}"
TRACE_JSONL_PATH="${BLADE_TRACE_JSONL_PATH:-./logs/traces.jsonl}"
PROFILE_SECONDS="${PROFILE_SECONDS:-0}"
PYTHON_PID="${PYTHON_PID:-}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK_DIR="${OUTPUT_DIR}/blade-agent-diagnostics-${STAMP}"

mkdir -p "${WORK_DIR}/metrics" "${WORK_DIR}/traces" "${WORK_DIR}/logs" "${WORK_DIR}/profiles"

curl -fsS "${BASE_URL}/metrics" -o "${WORK_DIR}/metrics/metrics-${STAMP}.prom" || true

if [[ -f "${SERVER_LOG_PATH}" ]]; then
  cp "${SERVER_LOG_PATH}" "${WORK_DIR}/logs/server.log"
fi

if [[ -f "${TRACE_JSONL_PATH}" ]]; then
  cp "${TRACE_JSONL_PATH}" "${WORK_DIR}/traces/spans.jsonl"
fi

if [[ "${PROFILE_SECONDS}" != "0" ]]; then
  if [[ -z "${PYTHON_PID}" ]]; then
    PYTHON_PID="$(pgrep -f 'blade_agent.server.cli|uvicorn.*blade_agent.server' | head -n 1 || true)"
  fi
  PY_SPY_CMD=()
  if command -v py-spy >/dev/null 2>&1; then
    PY_SPY_CMD=(py-spy)
  elif command -v uv >/dev/null 2>&1; then
    PY_SPY_CMD=(uv run py-spy)
  fi
  if [[ -z "${PYTHON_PID}" ]]; then
    echo "skipped: PYTHON_PID not found" > "${WORK_DIR}/profiles/py-spy-status.txt"
  elif [[ "${#PY_SPY_CMD[@]}" == "0" ]]; then
    echo "skipped: py-spy not installed" > "${WORK_DIR}/profiles/py-spy-status.txt"
  else
    profile_output="${WORK_DIR}/profiles/py-spy-${STAMP}.svg"
    set +e
    "${PY_SPY_CMD[@]}" record \
      --pid "${PYTHON_PID}" \
      --duration "${PROFILE_SECONDS}" \
      --output "${profile_output}" \
      > "${WORK_DIR}/profiles/py-spy-stdout.txt" \
      2> "${WORK_DIR}/profiles/py-spy-stderr.txt"
    profile_status=$?
    set -e
    if [[ "${profile_status}" == "0" && -f "${profile_output}" ]]; then
      echo "ok: ${profile_output}" > "${WORK_DIR}/profiles/py-spy-status.txt"
    else
      echo "failed: exit ${profile_status}" > "${WORK_DIR}/profiles/py-spy-status.txt"
    fi
  fi
fi

cat > "${WORK_DIR}/manifest.json" <<EOF
{
  "created_at": "${STAMP}",
  "base_url": "${BASE_URL}",
  "server_log_path": "${SERVER_LOG_PATH}",
  "trace_jsonl_path": "${TRACE_JSONL_PATH}",
  "profile_seconds": "${PROFILE_SECONDS}",
  "python_pid": "${PYTHON_PID}",
  "hostname": "$(hostname)",
  "uname": "$(uname -a | sed 's/"/\\"/g')"
}
EOF

tarball="${WORK_DIR}.tar.gz"
tar -C "${OUTPUT_DIR}" -czf "${tarball}" "$(basename "${WORK_DIR}")"
echo "${tarball}"

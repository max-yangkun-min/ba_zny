#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  container_fd_audit.sh --container <name-or-id> [--watch <seconds>]
  container_fd_audit.sh --pid <host-pid> [--watch <seconds>]

Examples:
  ./scripts/container_fd_audit.sh --container blade-agent
  ./scripts/container_fd_audit.sh --container blade-agent --watch 5
  ./scripts/container_fd_audit.sh --pid 1515824

The script runs on the Docker host and inspects the target process from /proc.
It is read-only. It summarizes fd limits, fd counts, file targets, SQLite files,
TCP sockets, Unix sockets, and likely Docker socket peers.
EOF
}

CONTAINER=""
PID=""
WATCH_SECONDS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --container|-c)
      CONTAINER="${2:-}"
      shift 2
      ;;
    --pid|-p)
      PID="${2:-}"
      shift 2
      ;;
    --watch|-w)
      WATCH_SECONDS="${2:-}"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "$CONTAINER" && -n "$PID" ]]; then
  echo "Use either --container or --pid, not both." >&2
  exit 2
fi

if [[ -z "$CONTAINER" && -z "$PID" ]]; then
  echo "Missing --container or --pid." >&2
  usage >&2
  exit 2
fi

if [[ -n "$CONTAINER" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker command is required when using --container." >&2
    exit 1
  fi
  PID="$(docker inspect -f '{{.State.Pid}}' "$CONTAINER")"
fi

if [[ ! "$PID" =~ ^[0-9]+$ || ! -d "/proc/$PID" ]]; then
  echo "Process does not exist on host: $PID" >&2
  exit 1
fi

print_section() {
  printf '\n== %s ==\n' "$1"
}

fd_targets() {
  local fd
  for fd in /proc/"$PID"/fd/*; do
    readlink "$fd" 2>/dev/null || true
  done
}

fd_rows() {
  local fd target
  for fd in /proc/"$PID"/fd/*; do
    target="$(readlink "$fd" 2>/dev/null || true)"
    [[ -n "$target" ]] || continue
    printf '%s\t%s\n' "${fd##*/}" "$target"
  done
}

fd_type_of_target() {
  sed -E \
    -e 's/^socket:\[[0-9]+\]$/socket/' \
    -e 's/^pipe:\[[0-9]+\]$/pipe/' \
    -e 's/^anon_inode:.*/anon_inode/' \
    -e 's#^/.*#file#' \
    -e 's/^\.$/file/'
}

socket_inodes() {
  fd_targets | sed -nE 's/^socket:\[([0-9]+)\]$/\1/p' | sort -n
}

print_basic() {
  local fd_count
  fd_count="$(ls /proc/"$PID"/fd 2>/dev/null | wc -l | tr -d ' ')"

  print_section "Target"
  echo "pid: $PID"
  if [[ -r "/proc/$PID/cmdline" ]]; then
    tr '\0' ' ' <"/proc/$PID/cmdline" | sed 's/[[:space:]]*$//'
    echo
  fi
  echo "fd_count: $fd_count"

  print_section "Limits"
  if [[ -r "/proc/$PID/limits" ]]; then
    grep -E '^(Limit|Max open files)' "/proc/$PID/limits" || true
  else
    echo "Cannot read /proc/$PID/limits"
  fi

  print_section "System File Table"
  if [[ -r /proc/sys/fs/file-nr ]]; then
    awk '{print "allocated:", $1, "unused:", $2, "max:", $3}' /proc/sys/fs/file-nr
  else
    echo "Cannot read /proc/sys/fs/file-nr"
  fi
}

print_fd_summary() {
  print_section "FD Type Counts"
  fd_targets | fd_type_of_target | sort | uniq -c | sort -nr

  print_section "Top FD Targets"
  fd_targets | sort | uniq -c | sort -nr | head -40

  print_section "Regular Files"
  fd_targets | grep -E '^/' | sort | uniq -c | sort -nr | head -80 || true

  print_section "SQLite Files"
  fd_targets | grep -E '\.(db|sqlite|sqlite3)(-|$)' | sort | uniq -c | sort -nr | head -80 || true

  print_section "FD Number Buckets"
  ls /proc/"$PID"/fd 2>/dev/null \
    | awk '{bucket=int($1/100)*100; count[bucket]++} END{for (b in count) print b "-" b+99, count[b]}' \
    | sort -n
}

print_tcp_sockets() {
  print_section "TCP Sockets"
  if ! command -v ss >/dev/null 2>&1; then
    echo "ss command not found."
    return
  fi

  local rows
  rows="$(ss -tanp 2>/dev/null | grep "pid=$PID," || true)"
  if [[ -z "$rows" ]]; then
    echo "No TCP sockets found for pid."
    return
  fi

  echo "$rows" | awk '{print $1}' | sort | uniq -c | sort -nr

  echo
  echo "Top TCP peers:"
  echo "$rows" \
    | awk '{print $1, $4, $5}' \
    | sed -E 's/:[0-9]+$/:PORT/' \
    | sort | uniq -c | sort -nr | head -40
}

print_unix_sockets() {
  print_section "Unix Sockets"
  if ! command -v ss >/dev/null 2>&1; then
    echo "ss command not found."
    return
  fi

  local socket_count inode_file ss_file
  socket_count="$(fd_targets | grep -c '^socket:' || true)"
  echo "socket_fd_count: $socket_count"

  inode_file="$(mktemp)"
  ss_file="$(mktemp)"

  socket_inodes >"$inode_file"
  ss -xapn 2>/dev/null >"$ss_file" || true

  echo
  echo "Unix socket rows owned by pid:"
  grep "pid=$PID," "$ss_file" | sed -E 's/users:.*//' | head -80 || true

  echo
  echo "Socket inode matches from /proc fd table:"
  awk 'NR==FNR {inode[$1]=1; next} {
    for (i = 1; i <= NF; i++) {
      if ($i in inode) {
        print $0
        next
      }
    }
  }' "$inode_file" "$ss_file" | head -120 || true

  echo
  echo "Likely docker.sock related rows:"
  awk 'NR==FNR {inode[$1]=1; next} {
    matched=0
    for (i = 1; i <= NF; i++) {
      if ($i in inode) matched=1
    }
    if (matched && ($0 ~ /docker\.sock|containerd|dockerd/)) print $0
  }' "$inode_file" "$ss_file" | head -120 || true

  rm -f "$inode_file" "$ss_file"
}

print_socket_samples() {
  print_section "Socket FD Samples"
  fd_rows | awk -F '\t' '$2 ~ /^socket:/ {print $1, $2}' | sort -n | head -80
}

run_once() {
  date '+timestamp: %Y-%m-%d %H:%M:%S %z'
  print_basic
  print_fd_summary
  print_tcp_sockets
  print_unix_sockets
  print_socket_samples
}

if [[ -n "$WATCH_SECONDS" ]]; then
  if [[ ! "$WATCH_SECONDS" =~ ^[0-9]+$ || "$WATCH_SECONDS" -lt 1 ]]; then
    echo "--watch must be a positive integer." >&2
    exit 2
  fi
  while true; do
    run_once
    printf '\n%s\n\n' "---- sleeping ${WATCH_SECONDS}s ----"
    sleep "$WATCH_SECONDS"
  done
else
  run_once
fi

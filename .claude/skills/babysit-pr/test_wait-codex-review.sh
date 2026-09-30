#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")" && pwd)
wait_script="${WAIT_SCRIPT:-$root/wait-codex-review.sh}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
calls="$tmp/calls"

cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$FAKE_CALLS"
if [[ "$*" == *"--slurp"* ]]; then echo 'unknown flag: --slurp' >&2; exit 1; fi
if [[ "${FAKE_SCENARIO:-}" == api-failure && "$*" == api* ]]; then exit 1; fi
if [[ "${FAKE_SCENARIO:-}" == reaction-failure && "$*" == *reactions* ]]; then exit 1; fi
if [[ "$*" == "api user"* ]]; then echo '{"login":"reviewer"}'; exit 0; fi
if [[ "$*" == "pr view"* && "$*" == *"headRefOid"* ]]; then
  n=$(grep -c 'headRefOid' "$FAKE_CALLS" || true)
  if [[ "${FAKE_SCENARIO:-}" == head-update && $n -gt 1 ]]; then echo 'new-head'; else echo 'abcdef1'; fi
  exit 0
fi
if [[ "$*" == "pr view"* && "$*" == *"mergeable"* ]]; then
  [[ "${FAKE_SCENARIO:-}" == conflict ]] && echo '{"mergeable":"CONFLICTING"}' || echo '{"mergeable":"MERGEABLE"}'
  exit 0
fi
if [[ "$*" == *"commits/abcdef1"* || "$*" == *"commits/new-head"* ]]; then echo '2026-08-21T15:30:00Z'; exit 0; fi
if [[ "$*" == *"issues/1831/comments"* ]]; then
  case "${FAKE_SCENARIO:-}" in
    invocation) payload='[{"body":"@codex","created_at":"2026-08-23T00:00:00Z","user":{"login":"reviewer"}}]';;
    summary) payload='[{"body":"<!-- codex-pull-request-review-summary -->\n| Review | Status | Commit |\n| --- | --- | --- |\n| Code Review | Completed | `abcdef1` |","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    no-findings) payload='[{"body":"@codex","created_at":"2026-08-22T00:00:00Z","user":{"login":"reviewer"}},{"body":"Review complete: no significant actionable problems found.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    old-no-findings) payload='[{"body":"Review complete: no significant actionable problems found.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    not-completed) payload='[{"body":"<!-- codex-pull-request-review-summary -->\n| Review | Status | Commit |\n| --- | --- | --- |\n| Code Review | Not Completed | `abcdef1` |","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    failed-summary) payload='[{"body":"<!-- codex-pull-request-review-summary -->\n| Review | Status | Commit | Review trigger |\n| --- | --- | --- | --- |\n| Code Review | Failed <relative-time datetime=\"2026-08-23T00:00:05Z\">x</relative-time> | `abcdef1` | Manual request |","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    went-wrong) payload='[{"body":"Codex Review: Something went wrong. Try again later by commenting @codex review.\n\n```\nFailed to set up container\n```","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    usage-limits) payload='[{"body":"You have reached your Codex usage limits for code reviews.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    lgtm) payload='[{"body":"LGTM — this is explanatory template text.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    mixed) payload='[{"body":"No major issues overall. [P1] Address the security vulnerability.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    mixed-race) payload='[{"body":"No major issues overall, but please address the race condition.","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    mixed-cn) payload='[{"body":"没有重大问题，但请修复竞态问题。","created_at":"2026-08-23T00:00:01Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    *) payload='[]';;
  esac
  if [[ "${FAKE_SCENARIO:-}" == multi-page ]]; then echo '[]'; fi
  echo "$payload"
  exit 0
fi
if [[ "$*" == *"issues/1831/reactions"* ]]; then
  case "${FAKE_SCENARIO:-thumb}" in
    thumb|head-update|multi-page)
      [[ "${FAKE_SCENARIO:-}" == multi-page ]] && echo '[]'
      echo '[{"content":"+1","created_at":"2026-08-21T15:34:59Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    eyes-thumb) echo '[{"content":"eyes","created_at":"2026-08-23T00:01:00Z","user":{"login":"chatgpt-codex-connector[bot]"}},{"content":"+1","created_at":"2026-08-23T00:02:00Z","user":{"login":"chatgpt-codex-connector[bot]"}}]';;
    *) echo '[]';;
  esac
  exit 0
fi
if [[ "$*" == "pr checks"* ]]; then
  [[ "${FAKE_SCENARIO:-}" == ci-failure ]] && echo '[{"name":"ci","state":"FAILURE"}]' || echo '[]'
  exit 0
fi
if [[ "$*" == "api graphql"* ]]; then
  if [[ "$*" == *"comments(last: 100)"* ]]; then echo '{"data":{"repository":{"pullRequest":{"comments":{"nodes":[]},"reviewThreads":{"nodes":[]}}}}}';
  elif [[ "${FAKE_SCENARIO:-}" == codex-pending ]]; then echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"isResolved":false,"comments":{"nodes":[{"databaseId":42,"author":{"login":"chatgpt-codex-connector"},"commit":{"oid":"abcdef1"}}]}}]},"reviews":{"nodes":[]}}}}}';
  elif [[ "${FAKE_SCENARIO:-}" == other-pending ]]; then echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"isResolved":false,"comments":{"nodes":[{"databaseId":43,"author":{"login":"human-reviewer"},"commit":{"oid":"abcdef1"}}]}}]},"reviews":{"nodes":[]}}}}}';
  elif [[ "${FAKE_SCENARIO:-}" == old-pending ]]; then echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[{"isResolved":false,"comments":{"nodes":[{"databaseId":44,"author":{"login":"human-reviewer"},"commit":{"oid":"olddead"}}]}}]},"reviews":{"nodes":[]}}}}}';
  else echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]},"reviews":{"nodes":[]}}}}}'; fi
  exit 0
fi
if [[ "$*" == *"pulls/1831/comments"* ]]; then echo '[]'; exit 0; fi
echo '[]'
GH
chmod +x "$tmp/bin/gh"
cat >"$tmp/bin/sleep" <<'SLEEP'
#!/usr/bin/env bash
exit 0
SLEEP
chmod +x "$tmp/bin/sleep"

run_case() {
  local scenario=$1 expected=$2 max_polls=${3:-1}
  : >"$calls"
  set +e
  FAKE_CALLS="$calls" FAKE_SCENARIO="$scenario" PATH="$tmp/bin:$PATH" \
    BABYSIT_POLL_INTERVAL=0 BABYSIT_MAX_POLLS="$max_polls" \
    bash "$wait_script" blade-hq/blade-agent 1831 >"$tmp/out" 2>"$tmp/err"
  local status=$?
  set -e
  [[ $status == "$expected" ]] || { cat "$tmp/out" "$tmp/err"; echo "${scenario}: expected $expected, got $status" >&2; return 1; }
}

# A restarted watcher must accept a terminal reaction created on the current head.
run_case thumb 1
run_case multi-page 1
# A new invocation makes the older terminal reaction invalid and, once the
# bounded wait expires, reports that no new review was triggered.
run_case invocation 6
# A head update invalidates the older head's reaction while the watcher is alive;
# the bounded wait reports that the new head was never reviewed.
run_case head-update 6 2
# A newer terminal reaction supersedes an earlier 👀 reaction.
run_case eyes-thumb 1
run_case summary 1
run_case no-findings 1
run_case old-no-findings 6
run_case not-completed 6
# Codex's own failure / refusal is reported at once (exit 6 on the first poll,
# with an explicit message), not after the full deadline.
for scenario in failed-summary went-wrong usage-limits; do
  run_case "$scenario" 6 1
  one_poll=$(grep -c 'issues/1831/comments' "$calls")
  run_case "$scenario" 6 5
  grep -q 'bot-side failure or refusal' "$tmp/out" || { echo "$scenario: no fast-fail message" >&2; exit 1; }
  [[ $(grep -c 'issues/1831/comments' "$calls") -eq "$one_poll" ]] || { echo "$scenario: did not exit on the first poll" >&2; exit 1; }
done
# A casual LGTM is not an auditable completion signal; it remains actionable.
run_case lgtm 0
run_case mixed 0
run_case mixed-race 0
run_case mixed-cn 0
# Existing priority rules remain unchanged.
run_case ci-failure 3
run_case conflict 4
run_case codex-pending 0
run_case other-pending 5
run_case old-pending 5
run_case api-failure 2
run_case reaction-failure 2

# Keep the bounded query on the newest reactions, so an old busy comment cannot
# hide a current terminal signal behind the first page.
if ! grep -q 'reactions(last: 10)' "$wait_script"; then
  echo 'reaction query does not request the newest bounded page' >&2
  exit 1
fi

# No per-comment reaction endpoint may be issued (the old implementation was N+1).
if grep -Eq 'issues/comments/.*/reactions|pulls/comments/.*/reactions' "$calls"; then
  echo 'per-comment reaction endpoint detected' >&2
  exit 1
fi
echo 'wait-codex-review fixture tests passed'

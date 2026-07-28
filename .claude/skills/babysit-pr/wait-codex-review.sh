#!/usr/bin/env bash
# wait-codex-review.sh — Block until PR needs attention or review is complete
#
# Usage: wait-codex-review.sh <owner/repo> <pr_number> [--ignore-check <check_name>]...
#
# Stop conditions (either one → exit 1 "review passed"):
#   A. Codex left a 👍 reaction on the PR body
#   B. All Codex review threads are resolved AND all Codex issue comments are replied
#      AND Codex is not currently reviewing (no 👀 reaction). Requires Codex to have
#      commented at least once — an empty PR with no icon means Codex hasn't woken up
#      yet; keep waiting.
#
# Exit codes:
#   0 — Unresolved Codex review thread(s) or unreplied Codex issue comment(s) exist
#       (stdout: JSON array of comment IDs)
#   1 — Review passed (condition A or B above)
#   2 — Timeout (max wait exceeded)
#   3 — Non-ignored CI check failure (stdout: JSON array of failed check names)
#   4 — Merge conflict detected
#   5 — Unresolved review thread(s) from other reviewers (stdout: JSON array of comment IDs)
#
# Notes:
#   - "Unresolved" uses GitHub's native `reviewThread.isResolved` flag.
#   - "Codex reviewed" = any Codex review thread exists on this PR (resolved or not).

set -uo pipefail

usage() {
    echo "Usage: wait-codex-review.sh <owner/repo> <pr_number> [--ignore-check <check_name>]..." >&2
    exit 64
}

(( $# >= 2 )) || usage

REPO="$1"
PR="$2"
shift 2

ignored_checks='[]'
while (( $# > 0 )); do
    case "$1" in
        --ignore-check)
            (( $# >= 2 )) || usage
            ignored_checks=$(jq -c --arg name "$2" '. + [$name] | unique' <<<"$ignored_checks")
            shift 2
            ;;
        *)
            usage
            ;;
    esac
done

OWNER="${REPO%/*}"
NAME="${REPO#*/}"

POLL_INTERVAL=60    # seconds between polls
MAX_POLLS=60        # max polls (~60 min)
CODEX_BOT="chatgpt-codex-connector"

responder_login=$(gh api user --jq '.login' 2>&1) || {
    echo "[babysit] WARNING: Failed to resolve authenticated GitHub user: $responder_login" >&2
    responder_login=""
}

poll_count=0

echo "[babysit] Watching PR #${PR} on ${REPO}"

# Single GraphQL call returns both the unresolved thread ids (split by author)
# and a boolean "has_codex_review" indicating Codex has touched this PR at all.
fetch_review_state() {
    gh api graphql \
        -f query='
          query($owner: String!, $repo: String!, $pr: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $pr) {
                reviewThreads(first: 100) {
                  nodes {
                    isResolved
                    comments(first: 1) {
                      nodes { databaseId author { login } }
                    }
                  }
                }
              }
            }
          }' \
        -f owner="$OWNER" -f repo="$NAME" -F pr="$PR" \
        | jq --arg bot "$CODEX_BOT" '
            .data.repository.pullRequest.reviewThreads.nodes as $threads
            | {
                has_codex_review: ([$threads[] | select(.comments.nodes[0].author.login == $bot)] | length > 0),
                codex: [ $threads[] | select(.isResolved == false and .comments.nodes[0].author.login == $bot) | .comments.nodes[0].databaseId ],
                others: [ $threads[] | select(.isResolved == false and .comments.nodes[0].author.login != $bot) | .comments.nodes[0].databaseId ]
              }'
}

while (( poll_count < MAX_POLLS )); do
    (( poll_count++ ))

    # --- Check 1: CI Actions status ---
    checks=$(gh pr checks "$PR" --repo "$REPO" --json name,state 2>&1)
    checks_status=$?
    if ! jq -e 'type == "array"' <<<"$checks" >/dev/null 2>&1; then
        echo "[babysit] WARNING: Failed to fetch CI checks (exit ${checks_status}): $checks" >&2
        checks="[]"
    fi

    failed_checks=$(jq -c --argjson ignored "$ignored_checks" \
        '[.[] | select(.state == "FAILURE" or .state == "ERROR") | .name | select(. as $name | $ignored | index($name) | not)]' \
        <<<"$checks" 2>/dev/null) || failed_checks="[]"

    if [ "$failed_checks" != "[]" ] && [ -n "$failed_checks" ]; then
        echo "[babysit] CI check(s) failed."
        echo "$failed_checks"
        exit 3
    fi

    pending_checks=$(jq \
        '[.[] | select(.state == "PENDING" or .state == "QUEUED" or .state == "IN_PROGRESS")] | length' \
        <<<"$checks" 2>/dev/null) || pending_checks=0

    if (( pending_checks > 0 )); then
        ci_pending=true
    else
        ci_pending=false
    fi

    # --- Check 2: Merge conflict ---
    pr_state=$(gh pr view "$PR" --repo "$REPO" --json mergeable 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch PR status: $pr_state" >&2
        pr_state='{"mergeable":"UNKNOWN"}'
    }
    mergeable=$(jq -r '.mergeable // "UNKNOWN"' <<<"$pr_state")

    if [ "$mergeable" = "CONFLICTING" ]; then
        echo "[babysit] Merge conflict detected."
        exit 4
    fi

    # --- Check 3: Unresolved review threads + codex history (single GraphQL call) ---
    state=$(fetch_review_state 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch review threads: $state" >&2
        state='{"has_codex_review":false,"codex":[],"others":[]}'
    }

    has_codex_review=$(echo "$state" | jq -r '.has_codex_review // false')
    codex_unresolved=$(echo "$state" | jq -c '.codex // []')
    others_unresolved=$(echo "$state" | jq -c '.others // []')

    if [ "$codex_unresolved" != "[]" ] && [ -n "$codex_unresolved" ]; then
        echo "[babysit] Unresolved Codex review thread(s) found."
        echo "$codex_unresolved"
        exit 0
    fi

    if [ "$others_unresolved" != "[]" ] && [ -n "$others_unresolved" ]; then
        echo "[babysit] Unresolved review thread(s) from other reviewers found."
        echo "$others_unresolved"
        exit 5
    fi

    # --- Check 4: Codex reactions on PR body (👀 reviewing, 👍 approved) ---
    # Reactions take precedence over issue-level comments: Codex posts a final
    # "no major issues" issue comment together with 👍, and that is a pass signal,
    # not a comment that requires a reply.
    reactions=$(gh api "repos/${REPO}/issues/${PR}/reactions" \
        --jq "[.[] | select(.user.login == \"${CODEX_BOT}[bot]\") | .content]" 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch reactions: $reactions" >&2
        reactions="[]"
    }

    has_eyes=$(echo "$reactions" | jq 'contains(["eyes"])')
    has_thumbsup=$(echo "$reactions" | jq 'contains(["+1"])')

    if [ "$has_eyes" = "true" ]; then
        echo "[babysit] (${poll_count}/${MAX_POLLS}) Codex is reviewing (👀)..."
        sleep "$POLL_INTERVAL"
        continue
    fi

    # --- Stop condition A: Codex 👍 approval ---
    if [ "$has_thumbsup" = "true" ]; then
        if [ "$ci_pending" = true ]; then
            echo "[babysit] (${poll_count}/${MAX_POLLS}) Codex approved (👍) but CI pending, waiting..."
            sleep "$POLL_INTERVAL"
            continue
        fi
        echo "[babysit] Codex approved (👍). Review complete."
        exit 1
    fi

    # --- Check 5: Unreplied Codex issue comments ---
    # Codex sometimes posts reviews as issue-level comments instead of review threads.
    # Detect Codex issue comments that have no reply from the authenticated babysitter.
    issue_comments=$(gh api "repos/${REPO}/issues/${PR}/comments" 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch issue comments: $issue_comments" >&2
        issue_comments="[]"
    }
    unreplied_issue_comments=$(jq -c --arg bot "${CODEX_BOT}[bot]" --arg responder "$responder_login" '
            [.[] | {id, login: .user.login}] as $all
            | ($all | map(select(.login == $responder)) | map(.id)) as $responder_comments
            | [
                $all[]
                | select(.login == $bot)
                | .id as $cid
                | select([$responder_comments[] | select(. > $cid)] | length == 0)
              ]
            | map(.id)
        ' <<<"$issue_comments" 2>/dev/null) || unreplied_issue_comments="[]"

    if [ "$unreplied_issue_comments" != "[]" ] && [ -n "$unreplied_issue_comments" ]; then
        echo "[babysit] Unreplied Codex issue comment(s) found."
        echo "$unreplied_issue_comments"
        exit 0
    fi

    # --- Check if Codex has left any issue comment (for stop condition B) ---
    has_codex_issue_comment=$(jq --arg bot "${CODEX_BOT}[bot]" \
        '[.[] | select(.user.login == $bot)] | length > 0' \
        <<<"$issue_comments" 2>/dev/null) || has_codex_issue_comment="false"
    codex_has_any_comment="false"
    if [ "$has_codex_review" = "true" ] || [ "$has_codex_issue_comment" = "true" ]; then
        codex_has_any_comment="true"
    fi

    # --- Stop condition B: Codex has reviewed + all resolved/replied + no 👀 ---
    if [ "$codex_has_any_comment" = "true" ]; then
        if [ "$ci_pending" = true ]; then
            echo "[babysit] (${poll_count}/${MAX_POLLS}) All Codex threads resolved but CI pending, waiting..."
            sleep "$POLL_INTERVAL"
            continue
        fi
        echo "[babysit] All Codex review threads resolved, no 👀. Review complete."
        exit 1
    fi

    # --- No Codex signal yet: either not woken up, or very early ---
    if [ "$ci_pending" = true ]; then
        echo "[babysit] (${poll_count}/${MAX_POLLS}) CI pending, waiting for CI and Codex..."
    else
        echo "[babysit] (${poll_count}/${MAX_POLLS}) Waiting for Codex review to start..."
    fi
    sleep "$POLL_INTERVAL"
done

echo "[babysit] Timeout after ${MAX_POLLS} polls."
exit 2

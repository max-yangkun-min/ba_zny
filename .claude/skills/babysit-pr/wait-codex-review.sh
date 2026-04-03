#!/usr/bin/env bash
# wait-codex-review.sh — Block until PR needs attention or review is complete
#
# Usage: wait-codex-review.sh <owner/repo> <pr_number>
#
# Exit codes:
#   0 — Unreplied Codex comments exist (stdout: JSON array of comment IDs)
#   1 — Review passed (no issues, Codex not reviewing)
#   2 — Timeout (max wait exceeded)
#   3 — CI check failure (stdout: JSON array of failed check names)
#   4 — Merge conflict detected
#   5 — Unreplied review comments from other reviewers (stdout: JSON array of comment IDs)

set -uo pipefail

REPO="${1:?Usage: wait-codex-review.sh <owner/repo> <pr_number>}"
PR="${2:?Usage: wait-codex-review.sh <owner/repo> <pr_number>}"

POLL_INTERVAL=60    # seconds between polls
MAX_POLLS=60        # max polls (~60 min)
STABLE_THRESHOLD=3  # consecutive "clear" polls before declaring passed
CODEX_BOT="chatgpt-codex-connector[bot]"

poll_count=0
stable_count=0
seen_review_signal=false  # Only declare pass after observing a review lifecycle signal

echo "[babysit] Watching PR #${PR} on ${REPO}"

while (( poll_count < MAX_POLLS )); do
    (( poll_count++ ))

    # --- Check 1: CI Actions status ---
    failed_checks=$(gh pr checks "$PR" --repo "$REPO" --json name,state \
        --jq '[.[] | select(.state == "FAILURE" or .state == "ERROR")] | [.[].name]' 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch CI checks: $failed_checks" >&2
        failed_checks="[]"
    }

    if [ "$failed_checks" != "[]" ] && [ -n "$failed_checks" ]; then
        echo "[babysit] CI check(s) failed."
        echo "$failed_checks"
        exit 3
    fi

    # --- Check 1b: CI still pending (don't declare pass while checks run) ---
    pending_checks=$(gh pr checks "$PR" --repo "$REPO" --json name,state \
        --jq '[.[] | select(.state == "PENDING" or .state == "QUEUED" or .state == "IN_PROGRESS")] | length' 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch pending checks: $pending_checks" >&2
        pending_checks=0
    }

    if (( pending_checks > 0 )); then
        ci_pending=true
    else
        ci_pending=false
    fi

    # --- Check 2: Merge conflict ---
    mergeable=$(gh pr view "$PR" --repo "$REPO" --json mergeable --jq '.mergeable' 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch mergeable status: $mergeable" >&2
        mergeable="UNKNOWN"
    }

    if [ "$mergeable" = "CONFLICTING" ]; then
        echo "[babysit] Merge conflict detected."
        exit 4
    fi

    # --- Check 3: Codex 👀 reaction (still reviewing) ---
    eyes=$(gh api "repos/${REPO}/issues/${PR}/reactions" \
        --jq "[.[] | select(.user.login == \"${CODEX_BOT}\" and .content == \"eyes\")] | length" 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch reactions: $eyes" >&2
        eyes=0
    }

    if (( eyes > 0 )); then
        echo "[babysit] (${poll_count}/${MAX_POLLS}) Codex is reviewing (👀)..."
        seen_review_signal=true
        stable_count=0
        sleep "$POLL_INTERVAL"
        continue
    fi

    # --- Check 4: Unreplied Codex comments ---
    # Use --slurp to aggregate all paginated pages into a single array before filtering
    unreplied_codex=$(gh api --paginate "repos/${REPO}/pulls/${PR}/comments" --jq '.' | jq -s '
        flatten |
        ( [.[] | select(.user.login == "chatgpt-codex-connector[bot]" and .in_reply_to_id == null) | .id] ) as $codex_ids |
        ( [.[] | select(.in_reply_to_id != null) | .in_reply_to_id] | unique ) as $replied_ids |
        [ $codex_ids[] | select( . as $id | $replied_ids | index($id) | not ) ]
    ' 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch comments: $unreplied_codex" >&2
        unreplied_codex="[]"
    }

    if [ "$unreplied_codex" != "[]" ] && [ -n "$unreplied_codex" ]; then
        echo "[babysit] Unreplied Codex comment(s) found."
        echo "$unreplied_codex"
        seen_review_signal=true
        exit 0
    fi

    # --- Check 5: Unreplied review comments from other reviewers ---
    # Only check top-level comments (in_reply_to_id == null) to avoid treating replies as unreplied items
    unreplied_others=$(gh api --paginate "repos/${REPO}/pulls/${PR}/comments" --jq '.' | jq -s '
        flatten |
        ( [.[] | select(.user.login != "chatgpt-codex-connector[bot]" and .in_reply_to_id == null) | .id] ) as $other_ids |
        ( [.[] | select(.in_reply_to_id != null) | .in_reply_to_id] | unique ) as $replied_ids |
        [ $other_ids[] | select( . as $id | $replied_ids | index($id) | not ) ]
    ' 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch other comments: $unreplied_others" >&2
        unreplied_others="[]"
    }

    if [ "$unreplied_others" != "[]" ] && [ -n "$unreplied_others" ]; then
        echo "[babysit] Unreplied review comment(s) from other reviewers found."
        echo "$unreplied_others"
        exit 5
    fi

    # --- Check 6: Explicit approval (👍 reaction) ---
    thumbsup=$(gh api "repos/${REPO}/issues/${PR}/reactions" \
        --jq "[.[] | select(.user.login == \"${CODEX_BOT}\" and .content == \"+1\")] | length" 2>&1) || {
        echo "[babysit] WARNING: Failed to fetch reactions: $thumbsup" >&2
        thumbsup=0
    }

    if (( thumbsup > 0 )); then
        seen_review_signal=true
        if [ "$ci_pending" = true ]; then
            echo "[babysit] Codex approved (👍) but CI still pending, waiting for CI..."
        else
            echo "[babysit] Codex approved (👍). Review complete."
            exit 1
        fi
    fi

    # --- No issues found, increment stability ---
    # Only declare pass after: 1) observing a review lifecycle signal, and 2) CI is not pending
    if [ "$seen_review_signal" = true ] && [ "$ci_pending" = false ]; then
        (( stable_count++ ))
        if (( stable_count >= STABLE_THRESHOLD )); then
            echo "[babysit] Clear for ${STABLE_THRESHOLD} consecutive checks after review. Review complete."
            exit 1
        fi
        echo "[babysit] (${poll_count}/${MAX_POLLS}) Post-review quiet (stable ${stable_count}/${STABLE_THRESHOLD})..."
    elif [ "$ci_pending" = true ]; then
        stable_count=0
        echo "[babysit] (${poll_count}/${MAX_POLLS}) CI checks still pending, waiting..."
    else
        echo "[babysit] (${poll_count}/${MAX_POLLS}) Waiting for Codex review to start..."
    fi
    sleep "$POLL_INTERVAL"
done

echo "[babysit] Timeout after ${MAX_POLLS} polls."
exit 2

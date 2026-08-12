#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

: "${BLADE_API_URL:?BLADE_API_URL must be set by the test environment}"
: "${BLADE_API_TOKEN:?BLADE_API_TOKEN must be set by the test environment}"

TEST_OUTPUT="${BLADE_CHAT_TEST_OUTPUT:-$(mktemp -d)}"
BLADE="$REPO_ROOT/builtin/clis/blade-cli/dist/blade"
mkdir -p "$TEST_OUTPUT"

make -C builtin/clis/blade-cli build >/dev/null
curl -fsS "$BLADE_API_URL/api/health" >/dev/null

set +e
env -u BLADE_API_URL -u BLADE_API_TOKEN \
  "$BLADE" chat run '这条消息不应被发送。' \
  >"$TEST_OUTPUT/missing-env.txt" 2>&1
MISSING_ENV_STATUS=$?
set -e
test "$MISSING_ENV_STATUS" -eq 4
rg -q 'BLADE_API_URL' "$TEST_OUTPUT/missing-env.txt"
rg -q 'BLADE_API_TOKEN' "$TEST_OUTPUT/missing-env.txt"
! rg -Fq "$BLADE_API_TOKEN" "$TEST_OUTPUT/missing-env.txt"

"$BLADE" chat run '请只回复“CLI 对话测试通过”。不要调用任何工具。' \
  | tee "$TEST_OUTPUT/basic.txt"
rg -q 'session_id:' "$TEST_OUTPUT/basic.txt"
rg -q 'status: completed' "$TEST_OUTPUT/basic.txt"
rg -q 'CLI 对话测试通过' "$TEST_OUTPUT/basic.txt"

DETACHED_SESSION="$(
  "$BLADE" chat run \
    '请在 workspace 创建 output/detached.txt，内容必须是 detached run completed，然后回复已完成。' \
    -d --jq '.session_id'
)"
test -n "$DETACHED_SESSION"
"$BLADE" chat wait "$DETACHED_SESSION" | tee "$TEST_OUTPUT/detached.txt"
rg -q 'status: completed' "$TEST_OUTPUT/detached.txt"
"$BLADE" chat send "$DETACHED_SESSION" \
  '请把 output/detached.txt 的内容改为 long detach flag completed。' \
  --detach
"$BLADE" chat wait "$DETACHED_SESSION"

ASK_SESSION="$(
  "$BLADE" chat run \
    '在继续之前，请使用 AskUserQuestion 询问我选择蓝色还是绿色主题。' \
    --jq '.session_id'
)"
"$BLADE" chat send "$ASK_SESSION" \
  '蓝色。请把选择写入 output/theme.txt，然后结束。' \
  | tee "$TEST_OUTPUT/ask-user.txt"
rg -q 'status: completed' "$TEST_OUTPUT/ask-user.txt"

ASSET_SESSION="$(
  "$BLADE" chat run \
    '读取 input/source.txt，并严格按本地 Skill 的要求生成 output/summary.md。' \
    --solution "$REPO_ROOT/builtin/clis/blade-cli/testdata/chat/solution" \
    --biz-role mock-reviewer \
    --skill "$REPO_ROOT/builtin/clis/blade-cli/testdata/chat/skill" \
    --file "$REPO_ROOT/builtin/clis/blade-cli/testdata/chat/input/source.txt=input/source.txt" \
    -d --jq '.session_id'
)"
"$BLADE" chat wait "$ASSET_SESSION"
"$BLADE" session tree "$ASSET_SESSION" | tee "$TEST_OUTPUT/files.txt"
rg -q 'summary.md' "$TEST_OUTPUT/files.txt"

PPT_SESSION="$(
  "$BLADE" chat run \
    '请制作一份 3 页的“CLI Mock Review”演示文稿，包含封面、进展、下一步，并将有效的 PowerPoint 文件保存为 output/cli-mock-review.pptx。' \
    --file "$REPO_ROOT/builtin/clis/blade-cli/testdata/chat/make_mock_pptx.py=input/make_mock_pptx.py" \
    -d --jq '.session_id'
)"
"$BLADE" chat wait "$PPT_SESSION"
"$BLADE" session tree "$PPT_SESSION" --json \
  --jq '.[] | select(.path == "output/cli-mock-review.pptx")' \
  | tee "$TEST_OUTPUT/ppt-entry.json"
test -s "$TEST_OUTPUT/ppt-entry.json"
"$BLADE" session copy-file \
  "$PPT_SESSION" output/cli-mock-review.pptx \
  --out "$TEST_OUTPUT/cli-mock-review.pptx"
unzip -t "$TEST_OUTPUT/cli-mock-review.pptx"
unzip -p "$TEST_OUTPUT/cli-mock-review.pptx" '\[Content_Types\].xml' \
  | rg -q 'presentationml'
"$BLADE" session copy-dir "$PPT_SESSION" output \
  --out "$TEST_OUTPUT/ppt-output.zip"
unzip -t "$TEST_OUTPUT/ppt-output.zip"

STOP_SESSION="$(
  "$BLADE" chat run \
    '启动一个持续运行的 workspace 任务，并等待任务结束后再回复。' \
    -d --jq '.session_id'
)"
"$BLADE" chat stop "$STOP_SESSION" --wait \
  | tee "$TEST_OUTPUT/stopped.txt"
rg -q 'status: interrupted' "$TEST_OUTPUT/stopped.txt"

printf 'Blade CLI chat acceptance passed. Artifacts: %s\n' "$TEST_OUTPUT"

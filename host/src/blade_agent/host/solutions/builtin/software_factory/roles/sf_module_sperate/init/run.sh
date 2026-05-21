#!/usr/bin/env bash
set -euo pipefail
TOPICS_FILE="$WORKSPACE_DIR/topics-list.json"
if [ ! -f "$TOPICS_FILE" ]; then
  cat > "$TOPICS_FILE" <<'JSON'
{
  "topics": []
}
JSON
fi

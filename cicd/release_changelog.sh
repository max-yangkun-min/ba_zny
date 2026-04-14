#!/usr/bin/env bash

# 用法: cicd/release_changelog.sh <current_tag>
# 输出: stdout 输出 changelog 文本（含标题行 + 多行 commit 列表）
# 依赖: gh cli（需 GH_TOKEN 环境变量）+ git

set -euo pipefail

current_tag="${1:?current tag is required}"

has_successful_release() {
  local tag="$1"
  local output
  local rc

  output="$(
    gh run list \
      --workflow app-image-release.yml \
      --branch "${tag}" \
      --event push \
      --status success \
      --limit 1 \
      --json conclusion,headBranch \
      --jq '.[0] | select(.headBranch=="'"${tag}"'") | .conclusion // ""' \
      2>&1
  )"
  rc=$?

  if [ "${rc}" -ne 0 ]; then
    echo "release_changelog: gh run list failed for ${tag} (exit ${rc}): ${output}" >&2
    exit 2
  fi

  [ "${output}" = "success" ]
}

prev_tag=""

while IFS= read -r candidate_tag; do
  [ -n "${candidate_tag}" ] || continue

  if has_successful_release "${candidate_tag}"; then
    prev_tag="${candidate_tag}"
    break
  fi
done < <(
  git tag --sort=-v:refname |
    grep -E '^v[0-9]+\.[0-9]+\.[0-9]+' |
    awk -v cur="${current_tag}" '$0 == cur {found=1; next} found' ||
    true
)

if [ -n "${prev_tag}" ]; then
  changelog_title="📋 **更新内容** (${prev_tag} → ${current_tag})"
  raw_log="$(git log --pretty=format:"• %s" --no-merges "${prev_tag}..${current_tag}" -n 30)"
else
  changelog_title="📋 **更新内容**"
  raw_log="$(git log --pretty=format:"• %s" --no-merges "${current_tag}" -n 20)"
fi

printf '%s\n' "${changelog_title}"
if [ -n "${raw_log}" ]; then
  printf '%s\n' "${raw_log}"
fi

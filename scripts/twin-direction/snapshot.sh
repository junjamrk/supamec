#!/bin/bash
set -euo pipefail
dest=.audit/twin-direction/${1:?}
mkdir -p "$dest"
test ! -e "$dest/before.patch"
work=$(mktemp -d /tmp/supamec-patch.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
# 用独立的索引和对象目录，避免往工作区索引和仓库写入审计附件。
export GIT_INDEX_FILE="$work/index" GIT_OBJECT_DIRECTORY="$work" GIT_ALTERNATE_OBJECT_DIRECTORIES="$(git rev-parse --absolute-git-dir)/objects"
git read-tree f84341b
git add -A -- . ':!.audit'
git add -f .audit/twin-direction.tsv .audit/twin-direction/执行.md
git diff --no-ext-diff --cached --binary f84341b > "$work/all"
git apply --cached --reverse --check "$work/all"
mv "$work/all" "$dest/before.patch"

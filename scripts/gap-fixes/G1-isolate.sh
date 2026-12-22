#!/bin/bash
# 每次使用空的 HOME、状态库和程序目录。沿用接入阅读的离线回放环境。
set -eu
cd "$(dirname "$0")/../.."
export T=$(mktemp -d /tmp/supamec-gaps-check.XXXXXXXX)
exec bash .audit/connect-reading/replay/isolate "$@"

#!/usr/bin/env bash
# hb-wrap.sh —— 给一次 bench 运行留痕：不改 cwd（否则会破坏 outputs 的相对路径语义）
set -uo pipefail
LOG_ROOT="${HB_LOG_ROOT:-$HOME/bench-logs}"
DSH="${DSH_BIN:-/root/projects/my-harness/dsh}"
STAMP="$(date +%Y%m%d-%H%M%S)-$$"
DIR="$LOG_ROOT/$STAMP"; mkdir -p "$DIR"

# 命令行脱敏留档（--key 的值不落地）
printf '%s\n' "$*" | sed -E 's/(--key[= ])[^ ]+/\1[REDACTED]/g' > "$DIR/cmd.masked.txt"
printf '%s' "${*: -1}" > "$DIR/prompt.txt"          # 题目原文（最后一个参数）

"$DSH" "$@" 2> "$DIR/stderr.log" | tee "$DIR/stdout.raw"
code="${PIPESTATUS[0]}"

# 事后镜像：轨迹 + 产物快照（排除框架自用状态）
cp -f hb-trace.jsonl "$DIR/" 2>/dev/null
tar -cf "$DIR/workdir.tar" --exclude=./traces --exclude=./.cache . 2>/dev/null
printf 'exit=%s cwd=%s\n' "$code" "$PWD" >> "$DIR/stderr.log"
exit "$code"

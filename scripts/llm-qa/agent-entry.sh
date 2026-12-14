#!/bin/sh
set -eu
# 인증 데이터는 한 번 읽는 파이프로만 넘긴다. 로그인 폴더를 마운트하지 않는다.
umask 077
export CODEX_HOME=/tmp/login HOME=/tmp
mkdir "$CODEX_HOME"
mkfifo "$CODEX_HOME/auth.json"
exec 3<&0
cat <&3 >"$CODEX_HOME/auth.json" &
exec 3<&-
exec solveline-agent exec -C /workspace --auth chatgpt --sandbox workspace-write \
  --external-sandbox --network off --timeout 25m --output-schema /schema.json \
  --model "$1" --effort "$2" - </prompt

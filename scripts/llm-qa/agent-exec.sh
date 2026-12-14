#!/usr/bin/env bash
# solveline-llm-qa에서 불러온다. 실행 중 오류가 나면 다른 모델로 재시도하지 않는다.
AGENT_IMAGE=solveline-qa-agent:9a16c1c

select_agent() {
  case ${LLM_QA_ENGINE:-auto} in
    auto)
      if docker image inspect "$AGENT_IMAGE" >/dev/null 2>&1; then
        ENGINE=solveline-agent
      else
        ENGINE=codex
      fi ;;
    codex|solveline-agent) ENGINE=$LLM_QA_ENGINE ;;
    *) return 2 ;;
  esac
}

fix_exec() {
  local prompt=$1
  if [ "$ENGINE" = codex ]; then
    codex_exec "$WORK/src" workspace-write "$TOOLS/agent.schema.json" "$OUT/report.json" 25m "$prompt" \
      -c sandbox_workspace_write.network_access=false
    return
  fi

  printf '%s' "$prompt" >"$WORK/prompt" || return 1
  # 재검증 때 생성되는 .env.local 등은 모델에 노출하지 않는다.
  local -a masks=()
  if [ -f "$WORK/src/e2e/.env.local" ]; then
    masks+=(-v /dev/null:/workspace/e2e/.env.local:ro)
  fi
  docker run --rm -i --pull=never --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$(id -u):$(id -g)" --pids-limit 128 --memory 768m --tmpfs /tmp:rw,nosuid,nodev,size=128m \
    -v "$WORK/src:/workspace:ro" -v "$WORK/src/e2e/tests:/workspace/e2e/tests:rw" \
    -v "$TOOLS/agent-entry.sh:/agent-entry.sh:ro" -v "$TOOLS/agent.schema.json:/schema.json:ro" \
    -v "$WORK/prompt:/prompt:ro" "${masks[@]}" "$AGENT_IMAGE" "$MODEL" "$EFFORT" \
    >"$OUT/report.json" 2>"$OUT/codex.log" <"${CODEX_HOME:-$HOME/.codex}/auth.json"
}

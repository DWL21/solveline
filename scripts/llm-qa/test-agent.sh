#!/usr/bin/env bash
# Docker 안의 루프백 목 서버만 사용한다. 실제 로그인과 외부 네트워크는 쓰지 않는다.
set -eo pipefail
cd "$(dirname "$0")"
source ./agent-exec.sh
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
OUT=$WORK/out
TOOLS=$WORK/tools
CODEX_HOME=$WORK/mock
MODEL=mock
EFFORT=medium
mkdir -p "$WORK/src/e2e/tests" "$OUT" "$TOOLS" "$CODEX_HOME"
git -C ../.. archive HEAD | tar -x -C "$WORK/src"
(cd "$WORK/src" && pnpm install --offline --frozen-lockfile --filter @solveline/e2e...)
printf '%s' '{"tokens":{"access_token":"fake","account_id":"mock"}}' > "$CODEX_HOME/auth.json"
cp agent.schema.json "$TOOLS/"
cat > "$TOOLS/agent-entry.sh" <<'SH'
set -eu
node <<'JS' &
const http = require('node:http')
const assert = require('node:assert/strict')
let turn = 0
const path = 'e2e/tests/mock.spec.ts'
const report = {summary:'ok',changes:[{file:path,what:'test'}],checks:[],notes:''}
const call = (name,args) => ({type:'function_call',name,call_id:String(turn),arguments:JSON.stringify(args)})
http.createServer(async (req,res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const data = JSON.parse(body)
  assert.equal(req.headers.authorization, 'Bearer fake')
  assert.equal(data.model, 'mock')
  assert.deepEqual(data.text.format.schema,require('/schema.json'))
  const prompt = data.input[0].content
  assert.ok(['first','retry'].includes(prompt))
  let item
  switch(++turn) {
    case 1:
      item = call('write',{path,content:'// '+prompt})
      break
    case 2:
      item = call('bash',{command:'test ! -s e2e/.env.local && ! touch /workspace/forbidden && pnpm --filter @solveline/e2e typecheck && echo sandbox-ok'})
      break
    default:
      assert.match(JSON.stringify(data.input.at(-1)),/sandbox-ok/)
      item = {type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(report)}]}
  }
  res.writeHead(200,{'content-type':'text/event-stream'})
  for(const event of [{type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{status:'completed'}}]) res.write('data: '+JSON.stringify(event)+'\n\n')
  res.end()
}).listen(8123,'127.0.0.1',()=>require('node:fs').writeFileSync('/tmp/ready','ok'))
JS
until [ -f /tmp/ready ]; do kill -0 "$!" || exit 1; sleep .1; done
SH
sed 's|--auth chatgpt|--auth chatgpt --base-url http://127.0.0.1:8123|' agent-entry.sh >> "$TOOLS/agent-entry.sh"
docker() {
  if [ "$1" = run ]; then
    shift
    command docker run --network none "$@"
  else
    command docker "$@"
  fi
}
LLM_QA_ENGINE=auto
select_agent
[ "$ENGINE" = solveline-agent ] || { echo "Build $AGENT_IMAGE first" >&2; exit 1; }
for prompt in first retry; do
  fix_exec "$prompt" || { cat "$OUT/codex.log" >&2; exit 1; }
  [ "$(cat "$WORK/src/e2e/tests/mock.spec.ts")" = "// $prompt" ]
  node -e 'if (require(process.argv[1]).summary !== "ok") process.exit(1)' "$OUT/report.json"
  echo "$prompt OK"
  echo masked > "$WORK/src/e2e/.env.local"
done

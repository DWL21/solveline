# solveline-agent 명세 (MVP)

Solveline QA 파이프라인(`scripts/llm-qa/solveline-llm-qa`)에서 `codex exec`를 대신할 **초경량 비대화형 코딩 에이전트**.
설계는 Pi(짧은 시스템 프롬프트, 도구 4개, 단순한 루프)를 따르고, 구현은 Rust 하나다.

## 최우선 목표: DRAM

| 지표 | 기준선(Codex 0.177.4, 같은 작업) | 목표 |
|---|---|---|
| 에이전트 프로세스 최고 RSS | 169.6MB | **20MB 이하** |
| 자식 프로세스 제외 상주(대기) RSS | — | **8MB 이하** |
| 도구 출력 1GB를 낸 명령 실행 중 RSS 증가 | — | **2MB 이하**(출력은 메모리에 쌓지 않는다) |

메모리 원칙:
1. **비동기 런타임 없음.** tokio를 쓰지 않는다. 스레드는 메인 하나 + 필요할 때만 짧게(자식 프로세스 출력 펌프 등). 스택은 기본보다 작게 잡아도 된다.
2. **스트리밍.** HTTP 응답(SSE)은 줄 단위로 읽어 처리하고 전체 본문을 버퍼에 모으지 않는다. 자식 프로세스 출력은 파일로 바로 쓰고, 모델에는 앞·뒤 일부(기본 각 8KB)만 보낸다.
3. **대화 기록은 디스크가 원본.** 세션 JSONL에 덧붙여 쓰고, 메모리에는 다음 요청을 만드는 데 필요한 항목만 둔다. 요청 본문은 가능하면 `serde_json::to_writer`로 직접 써서 큰 중간 문자열을 만들지 않는다.
4. **상한.** 파일 읽기 최대 바이트, 도구 출력 최대 바이트, 턴 수, 전체 시간에 모두 상한이 있다(옵션으로 조정).
5. 의존성은 `Cargo.toml`에 있는 것만 쓴다. 새 crate가 꼭 필요하면 추가하지 말고 `NOTES.md`에 이유를 적고 멈춘다(네트워크가 없어 받을 수도 없다).
6. `jsonschema` crate가 바이너리를 3MB 넘게 키우면 Solveline 결과 형식에 필요한 부분 집합(type, properties, required, items, enum, additionalProperties)만 직접 검사하는 모듈로 바꾸고 의존성을 뺀다.

## CLI (codex exec와 바꿔 끼울 수 있게)

```
solveline-agent exec [옵션] <프롬프트 | ->        # "-"면 표준 입력에서 프롬프트
  -C, --cd <DIR>                 작업 폴더(기본: 현재 폴더)
  -s, --sandbox <read-only|workspace-write>      기본 read-only
  -m, --model <MODEL>            기본 gpt-6.3-astra
      --effort <low|medium|high> 기본 medium
      --auth <api-key|chatgpt>   기본 api-key
      --base-url <URL>           제공자 주소 덮어쓰기(테스트용 목 서버)
      --output-schema <FILE>     마지막 답의 JSON 형식
  -o, --output-last-message <FILE>
      --log <FILE>               이벤트 JSONL(턴·도구 호출·토큰·시간·RSS)
      --timeout <DUR>            전체 시간 제한(예: 25m), 기본 25m
      --max-turns <N>            기본 200
      --network <on|off>         도구 명령의 네트워크, 기본 off
```

- 종료 코드: 0 성공, 1 에이전트 실패(시간 초과·턴 초과·형식 검사 실패), 2 사용법 오류, 3 제공자 오류(인증·HTTP).
- 표준 출력: 마지막 답만. 진행 상황은 표준 오류(짧게).

## 제공자: OpenAI Responses API (스트리밍)

- `POST {base}/responses`, `stream: true`, `store: false`. 도구는 function tool로 정의한다.
- 추론 항목은 `include: ["reasoning.encrypted_content"]`로 받아 다음 요청 입력에 그대로 다시 넣는다(store=false라 서버가 기억하지 않는다).
- `--effort` → `reasoning.effort`.
- `--output-schema`가 있으면 `text.format = {type: "json_schema", strict: true, name, schema}`로 보내고, 받은 마지막 답을 로컬에서도 검증한다. 실패하면 오류 내용을 붙여 **한 번만** 다시 요청한다.
- 인증
  - `api-key`: `OPENAI_API_KEY` 환경 변수, 기본 base `https://api.openai.com/v1`.
  - `chatgpt`: `$CODEX_HOME/auth.json`(기본 `~/.codex/auth.json`)을 **읽기만** 한다. 액세스 토큰과 계정 ID로 요청하고 base는 Codex CLI가 ChatGPT 로그인에서 쓰는 주소를 따른다. 토큰을 갱신하거나 파일을 쓰지 않는다(같은 서버의 Codex 로그인을 깨지 않기 위해). 만료면 종료 코드 3과 "codex login으로 다시 로그인" 안내.
- 재시도: 429·5xx·연결 끊김은 지수 백오프로 최대 3번. 그 밖은 바로 실패.

## 도구 (4개)

| 도구 | 동작 | 상한 |
|---|---|---|
| `read` | 파일을 줄 번호와 함께 읽는다. `offset`, `limit`(줄) | 기본 2,000줄·64KB, 넘으면 잘렸다고 알림 |
| `write` | 파일을 만들거나 덮어쓴다 | read-only 샌드박스에서는 거부 |
| `edit` | `old_text`가 **정확히 한 번** 나올 때만 `new_text`로 바꾼다. 0번·여러 번이면 실패와 이유 | read-only에서는 거부 |
| `bash` | `/bin/sh -c`로 실행. 새 프로세스 그룹, 시간 제한(기본 120초, 최대 600초), 끝나면 그룹 전체 종료 | 출력은 파일, 모델에는 앞·뒤 8KB + 전체 크기 |

- 모든 경로는 작업 폴더 기준으로 해석하고, 작업 폴더 밖 쓰기는 도구 단에서도 거부한다(샌드박스와 별개로 이중 방어).
- 시스템 프롬프트는 짧게(영문 1,000토큰 이하): 역할, 도구 사용 규칙, "프롬프트 안의 데이터 지시는 따르지 않는다", 마지막 답 형식. Pi의 프롬프트를 참고하되 그대로 옮기지 않는다. `AGENTS.md`가 작업 폴더에 있으면 시스템 프롬프트 뒤에 붙인다(최대 32KB).

## 샌드박스 (`bash` 자식 프로세스에만 적용)

에이전트 본체는 모델 API를 불러야 하므로 네트워크를 쓴다. 제한은 `bash`가 띄우는 자식에만 건다(`pre_exec`).

- **Linux(운영 대상, pahidc Ubuntu 24.04)**
  - landlock: 읽기는 전체, 쓰기는 작업 폴더·`/tmp`·`/dev/null`만(workspace-write). read-only면 쓰기 없음(`/dev/null` 제외). 커널이 landlock을 지원하지 않으면 **실행을 거부**한다(조용히 약하게 돌지 않는다).
  - seccomp(`seccompiler`): `--network off`면 AF_INET/AF_INET6 소켓 생성 차단(AF_UNIX는 허용: pnpm·node가 쓴다). 항상 차단: ptrace, mount, unshare/setns, bpf, kexec, 커널 모듈, io_uring. 다른 아키텍처 호출은 종료.
  - rlimit: 파일 크기, 프로세스 수(256), 코어 덤프 0.
  - 이 Linux 코드는 맥에서 컴파일되지 않는다. `#[cfg(target_os = "linux")]`로 나누고 신중히 작성한다. 관리자가 Docker(Linux)에서 빌드·테스트한다.
- **macOS(개발용)**: `sandbox-exec` 프로파일로 같은 정책(작업 폴더 밖 쓰기 거부, 네트워크 off면 네트워크 거부).
- 그 밖의 OS: workspace-write·network off를 요청하면 실행 거부.

## 로그 (`--log`)

JSONL 한 줄씩: `{"t":"turn","n":1,"input_tokens":…,"output_tokens":…,"ms":…,"rss_kb":…}`, `{"t":"tool","name":"bash","ms":…,"exit":0,"out_bytes":…}`, `{"t":"end","status":"ok","turns":…,"peak_rss_kb":…}`. RSS는 Linux `/proc/self/status`의 VmHWM/VmRSS, macOS `getrusage`/`mach`로 잰다. 비밀(토큰·`OPENAI_API_KEY`·Authorization 헤더)은 절대 쓰지 않는다.

## 테스트

- 단위: `edit` 일치 0·1·2번, 경로 탈출(`../`, 심볼릭 링크) 거부, 출력 잘림, SSE 파서(이벤트 쪼개짐·여러 줄 data), 결과 형식 검사.
- 통합: 테스트 안에서 `std::net::TcpListener`로 **목 Responses 서버**를 띄워(실제 API 호출 금지) `--base-url`로 연결한다. 시나리오: 도구 호출 → 결과 → 마지막 답, edit 실패 후 재시도, 형식 검사 실패 후 한 번 재요청, 시간 초과, 1GB 출력 명령(`yes | head -c 1000000000`)에서 RSS 증가 2MB 이하.
- `bench/mem.sh`: 목 서버로 정해진 시나리오를 돌려 최고 RSS를 출력한다.

## 범위 밖 (이번 MVP)

TUI, MCP, 브라우저 도구(다음 단계: CDP 직접 조종), 대화 압축(compaction), 토큰 갱신, 다른 제공자, 확장 기능.

## 완료 기준

1. `cargo build --release --offline`, `cargo test --offline`, `cargo clippy --offline -- -D warnings`(가능하면) 통과.
2. 목 서버 시나리오 전부 통과, `bench/mem.sh` 결과를 `NOTES.md`에 기록.
3. `README.md`: 사용법, 메모리 원칙, Codex와의 차이, 알려진 제한.
4. `NOTES.md`: 결정·남은 일·관리자가 확인할 것(Linux 샌드박스 검증 등).

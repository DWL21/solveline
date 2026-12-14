# solveline-agent

Solveline QA 파이프라인에서 한 번의 프롬프트를 받아 작업하고 마지막 답을 출력하는 Rust CLI다. OpenAI Responses 스트림과 네 가지 도구를 사용한다.

## 시작하기

저장소 루트에서 `cd agent`로 이동한다. [QA 연결과 이미지 설치](../docs/decisions/0011-qa-agent-loop.md) 및 [메모리 측정 보고서](docs/REPORT.md)를 참고한다.

Rust 1.88 이상과 미리 받은 의존성이 필요하다.

```sh
cargo build --release --offline
target/release/solveline-agent exec --help
```

다음 예시는 실제 제공자에 연결한다. 실행 환경에 `OPENAI_API_KEY`를 설정하거나 `--auth chatgpt`를 사용한다. 키는 명령행에 넣지 않는다.

```sh
target/release/solveline-agent exec -C ./project \
  '테스트를 검토하고 누락된 경계 조건을 정리해 줘.'

target/release/solveline-agent exec -C ./project -s workspace-write \
  --output-schema qa.schema.json -o result.json --log events.jsonl \
  --timeout 10m --max-turns 40 - < prompt.txt
```

`-`는 표준 입력을 끝까지 읽는다. 두 번째 예시에서 스키마·결과·로그 경로는 `./project` 기준이다. 셸이 여는 `prompt.txt`는 호출한 디렉터리 기준이다. 표준 출력에는 성공한 마지막 답만 쓰고 진행과 오류는 표준 오류로 보낸다. `-o`는 같은 답을 파일에 저장한다. `--log`는 턴별 토큰 수와 시간, 도구 이름·종료 코드·출력 크기, 프로세스 RSS 및 종료 상태를 JSONL로 덧붙인다.

| 옵션 | 기본값과 동작 |
|---|---|
| `-C, --cd DIR` | 현재 디렉터리 |
| `-s, --sandbox` | `read-only` 또는 `workspace-write`. 기본은 읽기 전용 |
| `--network` | 셸의 네트워크는 기본 `off`. `on`으로 허용 |
| `-m, --model` | `gpt-6.3-astra` |
| `--effort` | `low`, `medium`(기본), `high` |
| `--auth` | `api-key`(기본) 또는 `chatgpt` |
| `--base-url` | 제공자 기본 주소를 덮어쓴다. 뒤에 `/responses`가 붙는다 |
| `--output-schema FILE` | 엄격한 JSON 응답 형식을 요청한다. 로컬 검증에 실패하면 오류와 함께 한 번 더 요청한다 |
| `--timeout`, `--max-turns` | 25분, 200턴. 시간 단위는 `ms`, `s`, `m`, `h`이며 단위가 없으면 초 |
| `--max-read-bytes` | 65,536바이트. 파일 읽기와 편집 대상의 상한 |
| `--max-output-bytes` | 16,384바이트. 셸의 앞뒤 발췌 합계 |

종료 코드는 성공 0, 시간·턴·형식 등 작업 실패 1, 사용법 오류 2, 인증·HTTP 등 제공자 오류 3이다. HTTP 429와 5xx, 연결 끊김은 최대 3회 재시도한다. 전체 시간 제한은 재시도에도 적용된다.

## 도구와 권한

- `read`는 1부터 시작하는 줄 번호를 붙인다. `offset`과 `limit`의 기본값은 1과 2,000이다. 남은 내용이 있으면 잘림을 표시한다.
- `write`는 기존 디렉터리 안에 파일을 만들거나 덮어쓴다. `edit`는 UTF-8 파일에서 비어 있지 않은 기존 문자열이 정확히 한 번 등장할 때만 치환한다. 두 도구는 쓰기 권한이 필요하다.
- 파일 도구는 작업 폴더 기준 상대 경로만 받는다. 상위 디렉터리, 심볼릭 링크, 일반 파일 이외의 대상과 하드 링크가 있는 파일의 변경을 거부한다.
- `bash`는 `/bin/sh -c`를 새 프로세스 그룹에서 실행한다. 기본 제한은 120초, 최대 600초다. 명령이 끝나거나 시간이 지나면 남은 그룹을 종료한다.
- Linux에서는 Landlock ABI 3 이상이 필요하다. 읽기는 전체 허용이다. 쓰기는 읽기 전용에서 `/dev/null`, 쓰기 모드에서 작업 폴더·`/tmp`·`/dev/null`로 제한한다. seccomp가 위험한 시스템 호출을 차단하고 네트워크가 꺼져 있으면 IPv4·IPv6 소켓 생성을 거부한다. Unix 소켓은 허용한다.
- macOS에서는 `sandbox-exec`으로 쓰기 경로와 네트워크를 제한한다. 중첩 샌드박스 등으로 적용할 수 없으면 셸 명령을 실행하지 않는다. 다른 OS에서는 셸 도구를 지원하지 않는다.

샌드박스는 셸 자식에만 적용된다. 제공자 요청과 사용자가 지정한 결과·로그 파일은 에이전트가 직접 처리한다. 셸은 시스템 파일을 읽을 수 있으므로 비밀 파일이 없는 전용 작업 계정에서 실행한다. `--base-url`로 지정한 서버에는 인증 헤더가 전송된다. 목 서버에는 가짜 인증 정보만 사용한다.

## 메모리와 Codex의 차이

동기 HTTP와 줄 단위 SSE 파서를 사용한다. 전체 대화는 임시 JSONL 파일에 보관한다. `store=false`이므로 암호화된 추론 항목과 도구 결과를 다음 요청 파일에 순서대로 복사한다. 셸의 표준 출력과 오류는 하나의 파일로 직접 흘려보내고 모델에는 기본 앞뒤 각 8KiB와 전체 크기를 보낸다. 임시 파일은 연 직후 디렉터리에서 제거하며 마지막 파일 핸들을 닫으면 공간을 반납한다. 긴 작업에는 충분한 임시 디스크 공간이 필요하다.

`codex exec`의 QA용 옵션 일부를 지원한다. 작업 폴더 최상위 `AGENTS.md`만 최대 32KiB 읽는다. TUI, MCP, 브라우저, 대화 압축, 세션 재개, 토큰 갱신은 제공하지 않는다. ChatGPT 인증은 `$CODEX_HOME/auth.json` 또는 `~/.codex/auth.json`의 로그인 정보를 읽기 전용으로 사용한다. 만료되면 `codex login`으로 다시 로그인한다.

로컬 스키마 검사는 `type`, `properties`, `required`, `items`, `enum`, `additionalProperties`만 지원한다. 예를 들어 `$ref`와 `pattern`은 로컬에서 검사하지 않는다. 입력·이벤트 크기 상한과 플랫폼별 검증 상태는 [NOTES.md](NOTES.md)에 정리했다.

## 오프라인 검증

```sh
cargo test --offline
cargo clippy --offline -- -D warnings
bench/mem.sh
```

테스트는 가짜 인증 정보와 목 Responses만 사용한다. 벤치마크는 10억 바이트를 임시 파일에 쓰므로 여유 공간을 확보한다. 루프백 바인딩 권한이 없으면 TCP 시나리오는 `SKIP`을 출력한다. 운영 검증에서는 `SOLVELINE_REQUIRE_TCP=1`을 설정해 이 경우 실패하도록 한다.

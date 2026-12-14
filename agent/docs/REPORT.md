# solveline-agent 보고서: 기능, 메모리, Codex와의 차이

작성: 2026-12-14. 모델은 모두 gpt-6.3-astra(추론 강도 medium), ChatGPT 로그인이다.
벤치마크 작업과 검증 스크립트는 [bench](bench/)에 있다.

## 1. 새 에이전트가 할 수 있는 것

| 기능 | 내용 |
|---|---|
| 비대화형 실행 | `solveline-agent exec`. `codex exec`와 같은 형태라 `solveline-llm-qa`에서 바꿔 끼울 수 있다 |
| 모델 | OpenAI Responses API 스트리밍. 인증은 `OPENAI_API_KEY` 또는 `~/.codex/auth.json`(읽기만 함, 갱신 안 함) |
| 도구 | `read`(줄 번호, 64KB 상한), `write`, `edit`(정확히 한 곳만 바꿈), `bash`(시간 제한, 출력은 파일로 받고 모델에는 앞·뒤 일부만) |
| 결과 형식 | `--output-schema`: 제공자의 strict JSON schema 출력 + 로컬 검사. 실패하면 한 번 다시 요청 |
| 샌드박스 | 셸 자식 프로세스에만 적용. Linux는 landlock(쓰기 경로)과 seccomp(IPv4·IPv6 소켓, 네임스페이스, ptrace, mount, bpf, io_uring 등 차단)와 rlimit. macOS는 `sandbox-exec`. 지원하지 않는 환경에서는 실행을 거부한다 |
| 컨테이너 모드 | `--external-sandbox`: 루트 파일 시스템이 읽기 전용인 Linux 컨테이너에서만 허용. landlock 대신 컨테이너가 쓰기를 막고, seccomp·rlimit은 유지 |
| 기록 | 이벤트 JSONL(턴, 토큰, 시간, RSS). 비밀은 기록하지 않는다 |
| 없는 것 | TUI, MCP, 브라우저 도구, 대화 압축, 토큰 갱신, 다른 제공자 |

규모: Rust 약 2,500줄, 바이너리 3.1~3.3MB, 직접 의존성 crate 7개(`ureq`, `serde`, `serde_json`, `lexopt`, Linux 전용 `landlock`·`seccompiler`, Unix 전용 `libc`).

## 2. 기준 작업: 임의 문제 제작

0009 출제 기준(`DAILY_AUTHOR_GUIDE`)으로 문제 1개를 `problem.json`으로 만들고 `verify.py`로 검증한다. [작업 정의](bench/TASK.md)를 참고한다.

### 2.1 Linux 컨테이너 비교 (Docker Desktop, 커널 6.12, 같은 작업, 번갈아 3회씩)

| | solveline-agent | Codex CLI 0.177.4 |
|---|---|---|
| 성공(verify PASS) | 3/3 | 3/3 |
| **컨테이너 전체 최고 메모리(cgroup memory.peak)** | **10.9~21.1MB** | **129.8~349.2MB** |
| 에이전트 프로세스 최고 RSS | 4.7~5.0MB | (컨테이너 값에 포함) |
| 걸린 시간 | 35~38초 | 34~40초 |
| 입력 토큰(전체) | 12,430~14,475 | 39,674~52,071(이 가운데 캐시 35,456~47,872) |
| 출력 토큰 | 1,291~1,368 | 1,038~1,404 |
| 턴 수 | 5~6 | 1 turn(내부 도구 호출 여러 번) |
| 이미지 | 149MB(Python 3.13 slim 포함) | 별도(node 24 slim + Codex) |

- 컨테이너 전체 최고 메모리는 **약 6~32배 적다**. Codex 쪽 값은 실행마다 차이가 컸다(130~349MB).
- 컨테이너 값에는 python 검증과 페이지 캐시가 포함된다. 에이전트 프로세스만 보면 5MB 안팎이다.
- 입력 토큰은 약 3~4배 적다. 다만 이 에이전트는 캐시된 토큰을 아직 기록하지 않아, 캐시를 뺀 실제 과금량끼리는 비교하지 못했다.

### 2.2 macOS 호스트 비교 (arm64, 프로세스 트리 RSS, 각 3회)

| | solveline-agent | Codex CLI 0.177.4 |
|---|---|---|
| 성공 | 3/3 | 3/3 |
| 트리 최고 | 13.8~14.2MB | 167.9~195.5MB |
| 걸린 시간 | 35~37초 | 34~41초 |

macOS의 RSS에는 시스템 공유 라이브러리가 포함돼 Linux보다 크게 나온다.

### 2.3 메모리 범위 (에이전트 프로세스)

| 상황 | 환경 | 최고 RSS |
|---|---|---|
| 목 서버, 대기 | Linux | 2.6MB |
| 목 서버, 1GB 명령 출력 | Linux | 2.75MB(증가 0KB) |
| 목 서버, 별도 프로세스·TCP | macOS | 대기 2.8MB, 최고 3.3MB |
| 실제 모델, 문제 제작 | Linux 컨테이너 | 4.7~5.1MB |
| 실제 모델, 문제 제작 | macOS | 13.8~14.2MB |

출력과 대화 기록을 메모리에 쌓지 않는 구조라, 작업 크기에 따른 증가는 수백 KB 수준이었다. 단 실제 모델로 긴 세션(문제 여러 개)과 32MB 상한 시험은 하지 못했다(§5).

## 3. Codex와의 차이

| 항목 | solveline-agent | Codex CLI |
|---|---|---|
| 목적 | Solveline 비대화형 작업 전용 | 범용(TUI, 앱, 플러그인, MCP) |
| 런타임 | 동기 Rust 단일 바이너리, 보조 프로세스 없음 | Rust 본체 + 보조 프로세스(`codex-code-mode-host`, 경우에 따라 node) |
| 시스템 프롬프트 | 짧음(첫 요청 약 540토큰) | 길음(첫 요청부터 수만 토큰, 대부분 캐시) |
| 도구 | 4개 | 셸, apply_patch, 계획, MCP 등 |
| 대화 기록 | 디스크 JSONL이 원본, 매 턴 전체를 다시 보냄(store=false) | 내부 관리 |
| Linux 샌드박스 | landlock + seccomp + rlimit(셸 자식에만). landlock이 없으면 거부, 읽기 전용 루트 컨테이너에서만 예외 | bubblewrap 계열. pahidc에서는 AppArmor 예외 필요(0011) |
| 브라우저 QA(0010) | 아직 없음 | Playwright MCP |
| 토큰 갱신 | 안 함(만료되면 종료 코드 3) | 함 |
| 출제 다양성(이번 측정) | 6회 모두 해시 L3 | 배열·문자열 3회, 해시 2회 |

## 4. 검증한 것

- macOS: 단위 13개 + 통합 4개(TCP 목 포함), clippy 경고 0.
- Linux(Docker): 단위 19개 + 통합 4개, clippy 경고 0.
  - seccomp가 IPv4·IPv6 소켓, unshare, ptrace, mount를 실제로 막고 Unix 소켓은 허용하는 것을 확인했다.
  - 코어 덤프 0, 프로세스 수 256 이하인 것을 확인했다.
  - 읽기 전용 루트가 아니면 `--external-sandbox`를 거부하는 것을 확인했다.
- macOS 샌드박스: 작업 폴더 쓰기는 되고, 홈 쓰기와 네트워크는 거부되는 것을 확인했다.
- **landlock 미검증:** Docker Desktop 커널은 `CONFIG_SECURITY_LANDLOCK`이 꺼져 있어 확인하지 못했다. pahidc에서 `SOLVELINE_REQUIRE_LANDLOCK=1 cargo test`로 확인해야 한다.

## 5. 남은 일과 위험

1. **pahidc 실측:** landlock 테스트와 실제 메모리 측정.
2. **메모리 범위 추가 측정:** 실제 모델 긴 세션(문제 여러 개), 50MB 파일 읽기, 컨테이너 32MB 상한 시험.
3. **캐시 토큰 기록:** `input_tokens_details.cached_tokens`를 로그에 남겨 과금량을 비교한다.
4. **비밀 읽기 차단:** 셸이 파일 시스템 전체를 읽을 수 있어 `~/.codex/auth.json`을 작업 폴더로 복사할 수 있다(Codex의 workspace-write도 같다). landlock 읽기 범위를 허용 목록으로 좁히거나, 컨테이너에서는 로그인 파일을 에이전트 본체만 읽게 분리한다.
5. **약관:** ChatGPT 로그인을 Codex 밖 클라이언트에서 쓰는 것은 사용자가 확인한다.
6. **출제 다양성:** 전용 컨테이너의 `TYPE`·`LEVEL` 환경 변수로 유형·난이도를 지정한다.
7. **측정 당시 계획** (현재 [QA 연결](../../docs/decisions/0011-qa-agent-loop.md) 완료) — `solveline-llm-qa`의 `fix`, 0009 문제 제작에 `LLM_QA_AGENT_CLI` 같은 교체 지점을 둔다.

# AGENTS.md — solveline-agent 작업 규칙

- 무엇을 만드는지는 `SPEC.md`가 기준이다. 애매하면 DRAM을 덜 쓰는 쪽을 고르고 `NOTES.md`에 적는다.
- 네트워크가 없다. 의존성은 이미 받아 두었으니 cargo는 `--offline`으로 쓴다. 새 crate를 추가하지 않는다.
- 실제 OpenAI API를 호출하지 않는다. 테스트는 목 서버만 쓴다. `~/.codex/auth.json` 등 비밀 파일을 읽거나 출력하지 않는다(코드에서 경로를 다루는 것은 괜찮다).
- `unsafe`는 `pre_exec`·libc 호출처럼 꼭 필요한 곳에만, 바로 위에 `// SAFETY:` 이유를 적는다.
- 모듈은 작게 나눈다: `main.rs`(CLI), `agent.rs`(루프), `provider.rs`(Responses·SSE), `tools/`(read·write·edit·bash), `sandbox/`(linux·macos), `schema.rs`, `log.rs`, `mem.rs`.
- 커밋은 기능 단위로 나누고 Conventional Commits(`feat: …`, `test: …`)로 쓴다. push하지 않는다.
- 끝나면 `cargo build --release --offline`, `cargo test --offline` 결과를 마지막 답에 그대로 적는다. 돌리지 않은 것은 돌리지 않았다고 쓴다.

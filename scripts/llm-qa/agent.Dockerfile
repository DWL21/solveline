# 빌드 컨텍스트는 solveline-agent 저장소다. 테스트 이미지에 Cargo 캐시가 있다.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM solveline-agent-test:latest AS build
WORKDIR /build
COPY Cargo.lock Cargo.toml ./
COPY src src
RUN cargo build --offline --locked --release

FROM ${NODE_IMAGE}
RUN if ! command -v pnpm >/dev/null; then npm install -g pnpm@10.18.3 && npm cache clean --force; fi && test "$(pnpm -v)" = 10.18.3
COPY --from=build /build/target/release/solveline-agent /usr/local/bin/
ENTRYPOINT ["sh", "/agent-entry.sh"]

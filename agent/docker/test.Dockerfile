# Linux 빌드·테스트·샌드박스 검증 이미지: docker build -f docker/test.Dockerfile -t solveline-agent-test . && docker run --rm solveline-agent-test
FROM rust:1.88-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
RUN rustup component add clippy
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main(){}' > src/main.rs && cargo fetch --locked && rm -rf src
COPY . .
ENV SOLVELINE_REQUIRE_TCP=1
CMD set -e; \
    cargo build --release --offline --locked; \
    ls -l target/release/solveline-agent; \
    cargo test --release --offline --locked -- --test-threads=1; \
    cargo clippy --offline --all-targets -- -D warnings; \
    cargo test --release --offline volume_memory -- --nocapture --test-threads=1 2>&1 | grep -E "rss|result"

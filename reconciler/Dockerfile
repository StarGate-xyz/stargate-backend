# Build context: this directory.
FROM rust:1.91.1-slim-bookworm AS build
# ring compiles a little C and assembly; the slim image already has gcc.
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
# Build the dependencies alone first, so source changes do not rebuild them.
RUN mkdir src && echo 'fn main() {}' > src/main.rs && touch src/lib.rs \
    && cargo build --release --locked && rm -rf src
COPY src src
RUN touch src/main.rs src/lib.rs && cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home --uid 10001 reconciler
COPY --from=build /src/target/release/stargate-reconciler /usr/local/bin/
USER 10001
EXPOSE 8080
ENTRYPOINT ["stargate-reconciler"]

FROM --platform=$BUILDPLATFORM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS web
WORKDIR /app/scene
COPY scene/package.json scene/package-lock.json ./
RUN npm ci --omit=dev
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY scene /app/scene
COPY web ./
RUN npm run build

FROM --platform=$BUILDPLATFORM rust:1.100.1-slim-trixie@sha256:ad7ede69a91f2774ba938f9beeb7971568f056854f269b7be7b27cfb4d72062e AS server
ENV CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
ARG TARGETARCH
WORKDIR /app/server
COPY server ./
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) target=x86_64-unknown-linux-musl ;; \
      arm64) target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    rustup target add "$target"; \
    cargo build --release --locked --target "$target" --bin observatory; \
    cp "target/$target/release/observatory" /observatory

FROM scratch
COPY --from=server /observatory /observatory
COPY --from=web /app/web/dist/observatory/browser /web
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/observatory"]

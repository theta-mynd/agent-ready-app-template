# syntax=docker/dockerfile:1
#
# Build from the repository root so both `proto/` and `apps/api/` are in context:
#   docker build -f apps/api/Dockerfile -t agent-ready-app-api .

FROM --platform=$BUILDPLATFORM rust:1.100.1-bookworm AS builder

ARG BUILDARCH
ARG TARGETARCH

RUN set -eu; \
    apt-get update; \
    packages="protobuf-compiler libprotobuf-dev"; \
    case "${TARGETARCH}" in \
        arm64) \
            rust_target="aarch64-unknown-linux-gnu"; \
            if [ "${BUILDARCH}" != "${TARGETARCH}" ]; then \
                packages="${packages} gcc-aarch64-linux-gnu g++-aarch64-linux-gnu binutils-aarch64-linux-gnu"; \
            fi \
            ;; \
        amd64) \
            rust_target="x86_64-unknown-linux-gnu"; \
            if [ "${BUILDARCH}" != "${TARGETARCH}" ]; then \
                packages="${packages} gcc-x86-64-linux-gnu g++-x86-64-linux-gnu binutils-x86-64-linux-gnu"; \
            fi \
            ;; \
        *) \
            echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; \
            exit 1 \
            ;; \
    esac; \
    apt-get install -y --no-install-recommends ${packages}; \
    rm -rf /var/lib/apt/lists/*; \
    rustup target add "${rust_target}"

WORKDIR /workspace/apps/api

# Copy shared Protobuf contracts preserving the `../../proto` layout expected by build.rs.
COPY proto /workspace/proto

# Copy crate manifests and build scripts.
COPY apps/api/Cargo.toml apps/api/Cargo.lock ./
COPY apps/api/build.rs ./
COPY apps/api/migrations ./migrations
COPY apps/api/src ./src

RUN set -eu; \
    case "${TARGETARCH}" in \
        arm64) \
            rust_target="aarch64-unknown-linux-gnu"; \
            gnu_prefix="aarch64-linux-gnu-"; \
            cargo_target_env="AARCH64_UNKNOWN_LINUX_GNU"; \
            cc_target_env="aarch64_unknown_linux_gnu" \
            ;; \
        amd64) \
            rust_target="x86_64-unknown-linux-gnu"; \
            gnu_prefix="x86_64-linux-gnu-"; \
            cargo_target_env="X86_64_UNKNOWN_LINUX_GNU"; \
            cc_target_env="x86_64_unknown_linux_gnu" \
            ;; \
        *) \
            echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; \
            exit 1 \
            ;; \
    esac; \
    if [ "${BUILDARCH}" != "${TARGETARCH}" ]; then \
        export "CARGO_TARGET_${cargo_target_env}_LINKER=${gnu_prefix}gcc"; \
        export "CC_${cc_target_env}=${gnu_prefix}gcc"; \
        export "CXX_${cc_target_env}=${gnu_prefix}g++"; \
        export "AR_${cc_target_env}=${gnu_prefix}ar"; \
        strip_bin="${gnu_prefix}strip"; \
    else \
        strip_bin="strip"; \
    fi; \
    cargo build --release --locked --target "${rust_target}"; \
    "${strip_bin}" "/workspace/apps/api/target/${rust_target}/release/agent-ready-app-api"; \
    cp "/workspace/apps/api/target/${rust_target}/release/agent-ready-app-api" /workspace/agent-ready-app-api

FROM gcr.io/distroless/cc-debian12:nonroot AS runtime

WORKDIR /app

COPY --from=builder /workspace/agent-ready-app-api /app/agent-ready-app-api
COPY apps/api/certs/rds-global-bundle.pem /certs/rds-global-bundle.pem
COPY apps/api/certs/azure-pg-root-ca.pem /certs/azure-pg-root-ca.pem
COPY apps/api/THIRD_PARTY_LICENSES.txt /licenses/THIRD_PARTY_LICENSES.txt

ENV PORT=8080
ENV RUST_LOG=info

EXPOSE 8080

USER nonroot:nonroot

ENTRYPOINT ["/app/agent-ready-app-api"]

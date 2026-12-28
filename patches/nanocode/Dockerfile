# syntax=docker/dockerfile:1.7
FROM ubuntu:24.04 AS toolchain

ENV DEBIAN_FRONTEND=noninteractive
ENV RUSTUP_HOME=/usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo
ENV PATH=/usr/local/cargo/bin:/usr/lib/llvm-22/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git gnupg lsb-release wget software-properties-common \
    build-essential pkg-config libssl-dev python3 xz-utils \
    && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && wget -qO /tmp/llvm.sh https://apt.llvm.org/llvm.sh \
    && bash /tmp/llvm.sh 22 \
    && rm -f /tmp/llvm.sh \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.97.1 \
    && rustup target add wasm32-unknown-unknown \
    && rm -rf /var/lib/apt/lists/* \
    && node -v && rustc --version && /usr/lib/llvm-22/bin/clang --version

FROM toolchain AS builder

ARG NANOCODE_REUSE_WASM=0
ENV NANOCODE_REUSE_WASM=${NANOCODE_REUSE_WASM}
ENV NANOCODE_CC=/usr/lib/llvm-22/bin/clang

WORKDIR /build
COPY build.sh /build/patches/nanocode/build.sh
COPY nanocodex /build/patches/nanocode/nanocodex
COPY nanocode-ts /build/patches/nanocode/nanocode-ts

RUN --mount=type=cache,id=nanocode-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=nanocode-cargo-git,target=/usr/local/cargo/git \
    --mount=type=cache,id=nanocode-npm,target=/root/.npm \
    mkdir -p /out && \
    NANOCODE_SKIP_PACKED_TESTS=1 bash /build/patches/nanocode/build.sh /out/nanocode-ts.tgz && \
    sha256sum /out/nanocode-ts.tgz | awk '{print $1 "  nanocode-ts.tgz"}' > /out/nanocode-ts.tgz.sha256

FROM builder AS verify
COPY tests /build/patches/nanocode/tests
RUN --mount=type=cache,id=nanocode-npm,target=/root/.npm \
    mkdir -p /tmp/verify-sdk && \
    tar xzf /out/nanocode-ts.tgz -C /tmp/verify-sdk --strip-components=1 && \
    npm --prefix /tmp/verify-sdk install --no-save --no-audit --no-fund --ignore-scripts sql.js pg @types/node && \
    cp -r /build/patches/nanocode/tests /tmp/verify-sdk/tests && \
    node --test /tmp/verify-sdk/tests/*.ts && \
    rm -rf /tmp/verify-sdk

FROM scratch AS export
COPY --from=verify /out/nanocode-ts.tgz /nanocode-ts.tgz
COPY --from=verify /out/nanocode-ts.tgz.sha256 /nanocode-ts.tgz.sha256

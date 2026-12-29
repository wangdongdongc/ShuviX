# syntax=docker/dockerfile:1
#
# ShuviX Linux control-plane container image (multi-arch: linux/amd64, linux/arm64).
# Reuses the architecture-matched .deb produced by `electron-builder --linux deb`.
#
# Control-plane only: holds /config and /data, serves Web/WS gateway, LLM orchestration,
# policies, knowledge bases, and redaction. Agent commands, workspace files, terminal PTY,
# and external stdio MCP run in an external `shuvix-execd` execution environment
# (configured via SHUVIX_DEFAULT_EXECD_URL + SHUVIX_DEFAULT_EXECD_PSK).
#
# Local build example (after building the Linux .deb into apps/desktop/dist/):
#   docker build -f docker/Dockerfile -t shuvix:local .
#
# CI build example (staging .deb files in ./dist):
#   docker buildx build --platform linux/amd64,linux/arm64 \
#     -f docker/Dockerfile --build-arg DEB_DIR=dist -t ghcr.io/wangdongdongc/shuvix:latest .

ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE}

ARG TARGETARCH
ARG DEB_DIR=apps/desktop/dist

ENV DEBIAN_FRONTEND=noninteractive \
    PUID=1000 \
    PGID=1000 \
    TZ=UTC \
    SHUVIX_PORT=7766 \
    SHUVIX_CONFIG_DIR=/config \
    SHUVIX_DATA_DIR=/data \
    SHUVIX_HEADLESS=1 \
    SHUVIX_CONTAINER=1

COPY ${DEB_DIR}/*-${TARGETARCH}.deb /tmp/deb/
COPY docker/entrypoint.sh /usr/local/bin/shuvix-entrypoint.sh

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      tini \
      gosu \
      tzdata \
      ca-certificates \
      curl \
      libgbm1 \
      libdrm2 \
      fonts-liberation \
      fonts-wqy-microhei; \
    # Install the ShuviX .deb and let apt pull all Electron runtime shared libraries declared in Depends
    apt-get install -y --no-install-recommends /tmp/deb/*.deb; \
    rm -rf /tmp/deb /var/lib/apt/lists/*; \
    chmod 0755 /usr/local/bin/shuvix-entrypoint.sh; \
    groupadd -g 1000 shuvix; \
    useradd -u 1000 -g 1000 -m -s /bin/sh shuvix; \
    mkdir -p /config /data /data/home; \
    chown -R 1000:1000 /config /data

VOLUME ["/config", "/data"]

EXPOSE 7766

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD sh -c 'curl -fsS "http://127.0.0.1:${SHUVIX_PORT:-7766}/host-capabilities.json" >/dev/null || exit 1'

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/shuvix-entrypoint.sh"]

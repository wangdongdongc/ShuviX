#!/usr/bin/env bash
# ShuviX reference execution container entrypoint — PUID/PGID mapping + shuvix-execd launch.
#
# In-place execd upgrade without container recreation:
#   If `/run/shuvix-bin/shuvix-execd` exists and is executable (e.g. exported by the ShuviX
#   control-plane container via a shared volume), it is preferred over `/usr/local/bin/shuvix-execd`.
#   Restarting this container (`docker restart shuvix-runner`) picks up the new execd binary
#   while preserving the container's writable layer and all user-installed packages.
set -euo pipefail

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
SHUVIX_EXECD_LISTEN="${SHUVIX_EXECD_LISTEN:-tcp://0.0.0.0:7767}"
SHUVIX_WORKSPACE_DIR="${SHUVIX_WORKSPACE_DIR:-/workspace}"
SHUVIX_CHOWN_WORKSPACE="${SHUVIX_CHOWN_WORKSPACE:-0}"
SHUVIX_RUNNER_SUDO="${SHUVIX_RUNNER_SUDO:-0}"
SHUVIX_EXECD_SHARED_BIN="${SHUVIX_EXECD_SHARED_BIN:-/run/shuvix-bin/shuvix-execd}"
SHUVIX_EXECD_FALLBACK_BIN="${SHUVIX_EXECD_FALLBACK_BIN:-/usr/local/bin/shuvix-execd}"

log() {
  printf '[shuvix-runner] %s\n' "$*"
}

warn() {
  printf '[shuvix-runner] warning: %s\n' "$*" >&2
}

die() {
  printf '[shuvix-runner] error: %s\n' "$*" >&2
  exit 1
}

is_uint() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_yes() {
  case "${1:-}" in
    1 | true | TRUE | yes | YES) return 0 ;;
    *) return 1 ;;
  esac
}

is_uint "$PUID" || die "PUID must be a non-negative integer (got \"$PUID\")"
is_uint "$PGID" || die "PGID must be a non-negative integer (got \"$PGID\")"

if [ -n "${SHUVIX_EXECD_PSK:-}" ] && [ -n "${SHUVIX_EXECD_PSK_FILE:-}" ]; then
  die "Set either SHUVIX_EXECD_PSK or SHUVIX_EXECD_PSK_FILE, not both."
fi

if [ -z "${SHUVIX_EXECD_PSK:-}" ] && [ -z "${SHUVIX_EXECD_PSK_FILE:-}" ]; then
  if ! is_yes "${SHUVIX_EXECD_ALLOW_INSECURE:-0}"; then
    die "SHUVIX_EXECD_PSK (or SHUVIX_EXECD_PSK_FILE) is required (or set SHUVIX_EXECD_ALLOW_INSECURE=1 for local debugging)."
  fi
  warn "starting shuvix-execd without PSK encryption (SHUVIX_EXECD_ALLOW_INSECURE=1)"
fi

if [ -n "${SHUVIX_EXECD_PSK_FILE:-}" ] && [ ! -r "${SHUVIX_EXECD_PSK_FILE}" ]; then
  die "SHUVIX_EXECD_PSK_FILE is not readable: ${SHUVIX_EXECD_PSK_FILE}"
fi

EXECD_BIN="$SHUVIX_EXECD_FALLBACK_BIN"
if [ -n "$SHUVIX_EXECD_SHARED_BIN" ] && [ -x "$SHUVIX_EXECD_SHARED_BIN" ]; then
  EXECD_BIN="$SHUVIX_EXECD_SHARED_BIN"
fi
[ -x "$EXECD_BIN" ] || die "shuvix-execd binary not found or not executable at ${EXECD_BIN}"

CMD=("$EXECD_BIN" --listen "$SHUVIX_EXECD_LISTEN")
if [ -n "${SHUVIX_EXECD_PSK:-}" ]; then
  CMD+=(--psk-env SHUVIX_EXECD_PSK)
elif [ -n "${SHUVIX_EXECD_PSK_FILE:-}" ]; then
  CMD+=(--psk-file "$SHUVIX_EXECD_PSK_FILE")
fi
if [ -n "${SHUVIX_EXECD_TOKEN:-}" ]; then
  CMD+=(--auth-token-env SHUVIX_EXECD_TOKEN)
fi
if [ -n "${SHUVIX_EXECD_UNIX_MODE:-}" ]; then
  CMD+=(--unix-mode "$SHUVIX_EXECD_UNIX_MODE")
fi
if [ "$#" -gt 0 ]; then
  CMD+=("$@")
fi

export SHELL="${SHELL:-/bin/bash}"
export TERM="${TERM:-xterm-256color}"
export SHUVIX_WORKSPACE_DIR

CURRENT_UID="$(id -u)"

if [ "$CURRENT_UID" = "0" ]; then
  mkdir -p "$SHUVIX_WORKSPACE_DIR" /home/shuvix

  if [ "$PUID" = "0" ]; then
    warn "running shuvix-execd as root (PUID=0); prefer setting PUID/PGID to a non-root user"
    log "starting ${EXECD_BIN} (uid=0 gid=0 listen=${SHUVIX_EXECD_LISTEN} workspace=${SHUVIX_WORKSPACE_DIR})"
    exec "${CMD[@]}"
  fi

  if [ -w /etc/passwd ] && [ -w /etc/group ]; then
    groupmod -o -g "$PGID" shuvix
    usermod -o -u "$PUID" -g "$PGID" -d /home/shuvix shuvix
  fi
  export HOME="/home/shuvix"

  chown "${PUID}:${PGID}" /home/shuvix 2>/dev/null || true
  mkdir -p /home/shuvix/.shuvix/skills 2>/dev/null || true
  chown "${PUID}:${PGID}" /home/shuvix/.shuvix /home/shuvix/.shuvix/skills 2>/dev/null || true

  if is_yes "$SHUVIX_CHOWN_WORKSPACE"; then
    find "$SHUVIX_WORKSPACE_DIR" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown "${PUID}:${PGID}" {} + 2>/dev/null || \
      warn "could not update ownership on some files under ${SHUVIX_WORKSPACE_DIR}"
  else
    ws_owner="$(stat -c '%u:%g' "$SHUVIX_WORKSPACE_DIR" 2>/dev/null || echo '')"
    if [ "$ws_owner" != "${PUID}:${PGID}" ]; then
      chown "${PUID}:${PGID}" "$SHUVIX_WORKSPACE_DIR" 2>/dev/null || \
        warn "could not chown ${SHUVIX_WORKSPACE_DIR} to ${PUID}:${PGID}"
    fi
  fi

  if is_yes "$SHUVIX_RUNNER_SUDO"; then
    printf 'shuvix ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/shuvix-runner
    chmod 0440 /etc/sudoers.d/shuvix-runner
  else
    rm -f /etc/sudoers.d/shuvix-runner 2>/dev/null || true
  fi

  log "starting ${EXECD_BIN} (uid=${PUID} gid=${PGID} listen=${SHUVIX_EXECD_LISTEN} workspace=${SHUVIX_WORKSPACE_DIR})"
  exec gosu "${PUID}:${PGID}" "${CMD[@]}"
else
  mkdir -p "$SHUVIX_WORKSPACE_DIR"
  log "starting ${EXECD_BIN} (uid=${CURRENT_UID} gid=$(id -g) listen=${SHUVIX_EXECD_LISTEN} workspace=${SHUVIX_WORKSPACE_DIR})"
  exec "${CMD[@]}"
fi

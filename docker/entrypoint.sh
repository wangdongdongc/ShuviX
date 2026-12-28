#!/usr/bin/env bash
# ShuviX container entrypoint — linuxserver-style PUID/PGID directory ownership + Electron headless launch.
#
# Required/recommended mounts:
#   /config     -> SHUVIX_CONFIG_DIR    (replaces ~/.shuvix: agents, skills, policies, hooks, bots, knowledge, library, artifacts, widgets)
#   /data       -> SHUVIX_DATA_DIR      (replaces ~/.config/shuvix: shuvix.db, sessions, temp_workspace, tool_results, logs, home)
#   /workspace  -> SHUVIX_WORKSPACE_DIR (fixed project workspace root, iOS-style fixed-root picker)
set -euo pipefail

SHUVIX_BIN="${SHUVIX_BIN:-/opt/ShuviX/shuvix}"
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
SHUVIX_PORT="${SHUVIX_PORT:-7766}"
SHUVIX_CONFIG_DIR="${SHUVIX_CONFIG_DIR:-/config}"
SHUVIX_DATA_DIR="${SHUVIX_DATA_DIR:-/data}"
SHUVIX_WORKSPACE_DIR="${SHUVIX_WORKSPACE_DIR:-/workspace}"
SHUVIX_CHOWN_WORKSPACE="${SHUVIX_CHOWN_WORKSPACE:-0}"

log() {
  printf '[shuvix-entrypoint] %s\n' "$*"
}

warn() {
  printf '[shuvix-entrypoint] warning: %s\n' "$*" >&2
}

die() {
  printf '[shuvix-entrypoint] error: %s\n' "$*" >&2
  exit 1
}

is_uint() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_uint "$PUID" || die "PUID must be a non-negative integer (got \"$PUID\")"
is_uint "$PGID" || die "PGID must be a non-negative integer (got \"$PGID\")"
is_uint "$SHUVIX_PORT" || die "SHUVIX_PORT must be an integer between 1024 and 65535 (got \"$SHUVIX_PORT\")"
if [ "${#SHUVIX_PORT}" -gt 5 ] || [ "$SHUVIX_PORT" -lt 1024 ] || [ "$SHUVIX_PORT" -gt 65535 ]; then
  die "SHUVIX_PORT must be an integer between 1024 and 65535 (got \"$SHUVIX_PORT\")"
fi

check_mount() {
  local dir="$1" label="$2"
  if command -v mountpoint >/dev/null 2>&1; then
    if ! mountpoint -q "$dir" 2>/dev/null; then
      warn "${label} (${dir}) is not a mounted volume — data in ${dir} will be lost when the container is removed"
    fi
  fi
}

fix_tree_ownership() {
  local dir="$1"
  find "$dir" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown "${PUID}:${PGID}" {} + 2>/dev/null || \
    warn "could not update ownership on some files under ${dir}"
}

export SHUVIX_HEADLESS=1
export SHUVIX_CONTAINER=1
export SHUVIX_CONFIG_DIR
export SHUVIX_DATA_DIR
export SHUVIX_WORKSPACE_DIR
export HOME="${SHUVIX_DATA_DIR}/home"
export XDG_CONFIG_HOME="${SHUVIX_DATA_DIR}/.config"
_env_shell="$(printenv SHELL 2>/dev/null || true)"
_env_term="$(printenv TERM 2>/dev/null || true)"
export SHELL="${_env_shell:-/bin/bash}"
export TERM="${_env_term:-xterm-256color}"

CMD=(
  "$SHUVIX_BIN"
  --headless
  --container
  --port "$SHUVIX_PORT"
  "--user-data-dir=${SHUVIX_DATA_DIR}"
  --ozone-platform=headless
  --disable-gpu
  --no-sandbox
  --disable-dev-shm-usage
)
if [ "$#" -gt 0 ]; then
  CMD+=("$@")
fi

CURRENT_UID="$(id -u)"

if [ "$CURRENT_UID" = "0" ]; then
  mkdir -p "$SHUVIX_CONFIG_DIR" "$SHUVIX_DATA_DIR" "$HOME" "$XDG_CONFIG_HOME" "$SHUVIX_WORKSPACE_DIR"

  check_mount "$SHUVIX_CONFIG_DIR" "config directory"
  check_mount "$SHUVIX_DATA_DIR" "data directory"
  check_mount "$SHUVIX_WORKSPACE_DIR" "workspace directory"

  if [ "$PUID" = "0" ]; then
    warn "running as root (PUID=0); prefer setting PUID/PGID to a non-root user"
    log "starting ShuviX (uid=0 gid=0 port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} workspace=${SHUVIX_WORKSPACE_DIR})"
    exec "${CMD[@]}"
  fi

  # Adapt the pre-created shuvix user/group to PUID/PGID (linuxserver style)
  groupmod -o -g "$PGID" shuvix
  usermod -o -u "$PUID" -g "$PGID" -d "$HOME" shuvix

  fix_tree_ownership "$SHUVIX_CONFIG_DIR"
  fix_tree_ownership "$SHUVIX_DATA_DIR"

  # Avoid blind recursive chown on large mounted code repos unless explicitly requested
  if [ "$SHUVIX_CHOWN_WORKSPACE" = "1" ] || [ "$SHUVIX_CHOWN_WORKSPACE" = "true" ]; then
    fix_tree_ownership "$SHUVIX_WORKSPACE_DIR"
  else
    ws_owner="$(stat -c '%u:%g' "$SHUVIX_WORKSPACE_DIR" 2>/dev/null || echo '')"
    if [ "$ws_owner" != "${PUID}:${PGID}" ]; then
      chown "${PUID}:${PGID}" "$SHUVIX_WORKSPACE_DIR" 2>/dev/null || \
        warn "could not chown ${SHUVIX_WORKSPACE_DIR} to ${PUID}:${PGID}"
    fi
  fi

  log "starting ShuviX (uid=${PUID} gid=${PGID} port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} workspace=${SHUVIX_WORKSPACE_DIR})"
  exec gosu "${PUID}:${PGID}" "${CMD[@]}"
else
  mkdir -p "$SHUVIX_CONFIG_DIR" "$SHUVIX_DATA_DIR" "$HOME" "$XDG_CONFIG_HOME" "$SHUVIX_WORKSPACE_DIR" 2>/dev/null || true
  check_mount "$SHUVIX_CONFIG_DIR" "config directory"
  check_mount "$SHUVIX_DATA_DIR" "data directory"
  check_mount "$SHUVIX_WORKSPACE_DIR" "workspace directory"
  log "starting ShuviX as non-root (uid=${CURRENT_UID} gid=$(id -g) port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} workspace=${SHUVIX_WORKSPACE_DIR})"
  exec "${CMD[@]}"
fi

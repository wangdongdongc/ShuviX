#!/usr/bin/env bash
# ShuviX control-plane container entrypoint — PUID/PGID ownership + external shuvix-execd validation + Electron headless launch.
#
# Required mounts:
#   /config  -> SHUVIX_CONFIG_DIR (replaces ~/.shuvix: agents, skills, policies, hooks, bots, knowledge, library, artifacts, widgets)
#   /data    -> SHUVIX_DATA_DIR   (replaces ~/.config/shuvix: shuvix.db, sessions, tool_results, logs, home)
#
# Required external execution environment variables:
#   SHUVIX_DEFAULT_EXECD_URL       -> tcp://host:port or unix:///path/to/execd.sock
#   SHUVIX_DEFAULT_EXECD_PSK       -> 64-hex-char PSK (or SHUVIX_DEFAULT_EXECD_PSK_FILE)
#
# Optional:
#   SHUVIX_EXECD_BIN_EXPORT_DIR    -> directory (e.g. shared volume /run/shuvix-bin) where the latest static
#                                     shuvix-execd binary is atomically exported for in-place runner upgrades.
set -euo pipefail

SHUVIX_BIN="${SHUVIX_BIN:-/opt/ShuviX/shuvix}"
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
SHUVIX_PORT="${SHUVIX_PORT:-7766}"
SHUVIX_CONFIG_DIR="${SHUVIX_CONFIG_DIR:-/config}"
SHUVIX_DATA_DIR="${SHUVIX_DATA_DIR:-/data}"
SHUVIX_EXECD_BIN_EXPORT_DIR="${SHUVIX_EXECD_BIN_EXPORT_DIR:-}"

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

is_yes() {
  case "${1:-}" in
    1 | true | TRUE | yes | YES) return 0 ;;
    *) return 1 ;;
  esac
}

is_uint "$PUID" || die "PUID must be a non-negative integer (got \"$PUID\")"
is_uint "$PGID" || die "PGID must be a non-negative integer (got \"$PGID\")"
is_uint "$SHUVIX_PORT" || die "SHUVIX_PORT must be an integer between 1024 and 65535 (got \"$SHUVIX_PORT\")"
if [ "${#SHUVIX_PORT}" -gt 5 ] || [ "$SHUVIX_PORT" -lt 1024 ] || [ "$SHUVIX_PORT" -gt 65535 ]; then
  die "SHUVIX_PORT must be an integer between 1024 and 65535 (got \"$SHUVIX_PORT\")"
fi

# Container control-plane mode requires an external shuvix-execd execution environment
if [ -z "${SHUVIX_DEFAULT_EXECD_URL:-}" ]; then
  die "SHUVIX_DEFAULT_EXECD_URL is required in container mode (e.g. tcp://shuvix-runner:7767 or unix:///run/shuvix/execd.sock). See docker/docker-compose.yml."
fi

if [ -n "${SHUVIX_DEFAULT_EXECD_PSK:-}" ] && [ -n "${SHUVIX_DEFAULT_EXECD_PSK_FILE:-}" ]; then
  die "Set either SHUVIX_DEFAULT_EXECD_PSK or SHUVIX_DEFAULT_EXECD_PSK_FILE, not both."
fi

if [ -z "${SHUVIX_DEFAULT_EXECD_PSK:-}" ] && [ -z "${SHUVIX_DEFAULT_EXECD_PSK_FILE:-}" ]; then
  if ! is_yes "${SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE:-0}"; then
    die "SHUVIX_DEFAULT_EXECD_PSK (or SHUVIX_DEFAULT_EXECD_PSK_FILE) is required for authenticated encrypted execd connections (or set SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE=1 for local debugging)."
  fi
  warn "running without PSK encryption because SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE=1 is set"
fi

if [ -n "${SHUVIX_DEFAULT_EXECD_PSK_FILE:-}" ] && [ ! -r "${SHUVIX_DEFAULT_EXECD_PSK_FILE}" ]; then
  die "SHUVIX_DEFAULT_EXECD_PSK_FILE is not readable: ${SHUVIX_DEFAULT_EXECD_PSK_FILE}"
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

export_execd_binary() {
  local dest_dir="$1"
  if [ -z "$dest_dir" ]; then
    return 0
  fi
  local arch_dir=""
  case "$(uname -m)" in
    x86_64 | amd64) arch_dir="linux-x64" ;;
    aarch64 | arm64) arch_dir="linux-arm64" ;;
    *) warn "unsupported arch $(uname -m) for shuvix-execd export"; return 0 ;;
  esac
  local app_dir
  app_dir="$(dirname "$SHUVIX_BIN")"
  local src="${app_dir}/resources/execd/${arch_dir}/shuvix-execd"
  if [ ! -x "$src" ]; then
    warn "bundled shuvix-execd not found at ${src}; skipping export to ${dest_dir}"
    return 0
  fi
  if mkdir -p "$dest_dir" 2>/dev/null; then
    local tmp="${dest_dir}/.shuvix-execd.tmp.$$"
    if cp -f "$src" "$tmp" && chmod 0755 "$tmp" && mv -f "$tmp" "${dest_dir}/shuvix-execd"; then
      log "exported shuvix-execd (${arch_dir}) to ${dest_dir}/shuvix-execd"
    else
      rm -f "$tmp" 2>/dev/null || true
      warn "failed to export shuvix-execd into ${dest_dir}"
    fi
  else
    warn "cannot create export directory ${dest_dir}"
  fi
}

export SHUVIX_HEADLESS=1
export SHUVIX_CONTAINER=1
export SHUVIX_CONFIG_DIR
export SHUVIX_DATA_DIR
export HOME="${SHUVIX_DATA_DIR}/home"
export USER="${USER:-shuvix}"
export XDG_CONFIG_HOME="${SHUVIX_DATA_DIR}/.config"
export XDG_CACHE_HOME="${SHUVIX_DATA_DIR}/.cache"
export XDG_DATA_HOME="${SHUVIX_DATA_DIR}/.local/share"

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
  mkdir -p "$SHUVIX_CONFIG_DIR" "$SHUVIX_DATA_DIR" "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME"

  check_mount "$SHUVIX_CONFIG_DIR" "config directory"
  check_mount "$SHUVIX_DATA_DIR" "data directory"

  export_execd_binary "$SHUVIX_EXECD_BIN_EXPORT_DIR"

  if [ "$PUID" = "0" ]; then
    warn "running as root (PUID=0); prefer setting PUID/PGID to a non-root user"
    log "starting ShuviX control plane (uid=0 gid=0 port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} execd=${SHUVIX_DEFAULT_EXECD_URL})"
    exec "${CMD[@]}"
  fi

  # Adapt the pre-created shuvix user/group when rootfs is writable; on read-only rootfs drop straight to numeric PUID:PGID
  if [ -w /etc/passwd ] && [ -w /etc/group ]; then
    groupmod -o -g "$PGID" shuvix
    usermod -o -u "$PUID" -g "$PGID" -d "$HOME" shuvix
  fi

  fix_tree_ownership "$SHUVIX_CONFIG_DIR"
  fix_tree_ownership "$SHUVIX_DATA_DIR"

  log "starting ShuviX control plane (uid=${PUID} gid=${PGID} port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} execd=${SHUVIX_DEFAULT_EXECD_URL})"
  exec gosu "${PUID}:${PGID}" "${CMD[@]}"
else
  mkdir -p "$SHUVIX_CONFIG_DIR" "$SHUVIX_DATA_DIR" "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME"
  export_execd_binary "$SHUVIX_EXECD_BIN_EXPORT_DIR"
  log "starting ShuviX control plane (uid=${CURRENT_UID} gid=$(id -g) port=${SHUVIX_PORT} config=${SHUVIX_CONFIG_DIR} data=${SHUVIX_DATA_DIR} execd=${SHUVIX_DEFAULT_EXECD_URL})"
  exec "${CMD[@]}"
fi

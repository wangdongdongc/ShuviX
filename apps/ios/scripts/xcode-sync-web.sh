#!/bin/sh
set -eu

if [ "${SKIP_SHUVIX_WEB_SYNC:-0}" = "1" ]; then
  echo "[ShuviX] SKIP_SHUVIX_WEB_SYNC=1 — skipping web bundle build & copy."
  exit 0
fi

# Xcode's build environment strips user PATH entries; prepend common Node/npm locations.
export PATH="$HOME/.local/bin:$HOME/.volta/bin:$HOME/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! command -v npm >/dev/null 2>&1; then
  # Fallback for nvm installations
  if [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh"
  fi
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "error: npm not found in PATH ($PATH). Install Node.js or set PATH." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "[ShuviX] Building @shuvix/ios web bundle and copying into Xcode App/public..."
cd "$IOS_APP_DIR"
npm run build
npx cap copy ios

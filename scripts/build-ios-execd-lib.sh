#!/usr/bin/env bash
# Build embedded host shuvix-execd staticlib (Mach-O, non-LTO) for all requested iOS SDK archs and lipo them.
# Xcode runs script phases once per target (CURRENT_ARCH may be undefined_arch for multi-arch builds), so use ARCHS.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CRATE_DIR="$ROOT_DIR/crates/shuvix-execd"
SDK="${PLATFORM_NAME:-iphonesimulator}"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

OUT_BASE="${DERIVED_FILE_DIR:-$CRATE_DIR/target/ios-libs}"
OUT_DIR="$OUT_BASE/shuvix-execd-lib/$SDK"
mkdir -p "$OUT_DIR"

cd "$CRATE_DIR"
INPUT_ARCHS="${ARCHS:-arm64}"
INPUT_ARCHS="${INPUT_ARCHS//undefined_arch/}"
[ -n "$INPUT_ARCHS" ] || INPUT_ARCHS="arm64"

BUILT_LIBS=()
for ARCH in $INPUT_ARCHS; do
  if [ "$SDK" = "iphoneos" ]; then
    RUST_TARGET="aarch64-apple-ios"
  elif [ "$ARCH" = "x86_64" ]; then
    RUST_TARGET="x86_64-apple-ios"
  else
    RUST_TARGET="aarch64-apple-ios-sim"
  fi
  if [ -n "${EXECD_RUST_TARGET_OVERRIDE:-}" ]; then
    RUST_TARGET="$EXECD_RUST_TARGET_OVERRIDE"
  fi
  CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_STRIP=none CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 RUSTFLAGS="-C embed-bitcode=no" \
    cargo build --release --target "$RUST_TARGET" --lib
  BUILT_LIBS+=("target/$RUST_TARGET/release/libshuvix_execd.a")
done

if [ "${#BUILT_LIBS[@]}" -gt 1 ]; then
  lipo -create "${BUILT_LIBS[@]}" -output "$OUT_DIR/libshuvix_execd.a"
else
  cp "${BUILT_LIBS[0]}" "$OUT_DIR/libshuvix_execd.a"
fi
echo "[build-ios-execd-lib] staged -> $OUT_DIR/libshuvix_execd.a"

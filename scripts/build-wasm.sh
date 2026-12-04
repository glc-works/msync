#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CORE_DIR="${MSYNC_CORE_DIR:-$ROOT_DIR/../msync-core}"
OUT_DIR="$ROOT_DIR/apps/web/wasm"

if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "error: wasm-bindgen CLI not found on PATH" >&2
  exit 1
fi

echo "Building msync-wasm (wasm32-unknown-unknown --release) from $CORE_DIR..."
(
  cd "$CORE_DIR"
  cargo build --target wasm32-unknown-unknown --release -p msync-wasm
)

mkdir -p "$OUT_DIR"
wasm-bindgen --target web --out-dir "$OUT_DIR" "$CORE_DIR/target/wasm32-unknown-unknown/release/msync_wasm.wasm"
echo "Generated WASM bundle in $OUT_DIR"
ls -lh "$OUT_DIR"

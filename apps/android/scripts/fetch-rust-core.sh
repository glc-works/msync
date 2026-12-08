#!/usr/bin/env bash
set -euo pipefail

# Reproducibly fetches prebuilt Rust msync-core UniFFI Android shared libraries (arm64-v8a & armeabi-v7a)
# from official glc-works/msync-core GitHub Releases with strict SHA-256 verification.

TAG="v0.3.0"
EXPECTED_SHA256="fc2b477078d2663a589647995958bb3fe5dc7fe09287c15c2b3c31301b123dc4"
URL="https://github.com/glc-works/msync-core/releases/download/${TAG}/msync-android-jniLibs.tar.gz"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JNI_DIR="${SCRIPT_DIR}/../app/src/main/jniLibs"

if [ -f "${JNI_DIR}/arm64-v8a/libmsync_uniffi.so" ] && [ -f "${JNI_DIR}/armeabi-v7a/libmsync_uniffi.so" ]; then
  echo "Rust msync-core ${TAG} jniLibs already present in ${JNI_DIR}"
  exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ARCHIVE="${TMP_DIR}/msync-android-jniLibs.tar.gz"
echo "Downloading ${URL}..."
curl -fsSL "$URL" -o "$ARCHIVE"

ACTUAL_SHA256="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "ERROR: SHA-256 mismatch for msync-android-jniLibs.tar.gz!" >&2
  echo "  expected: ${EXPECTED_SHA256}" >&2
  echo "  actual:   ${ACTUAL_SHA256}" >&2
  exit 1
fi

tar -xzf "$ARCHIVE" -C "$TMP_DIR"
mkdir -p "${JNI_DIR}/arm64-v8a" "${JNI_DIR}/armeabi-v7a"
cp "${TMP_DIR}/arm64-v8a/libmsync_uniffi.so" "${JNI_DIR}/arm64-v8a/libmsync_uniffi.so"
cp "${TMP_DIR}/armeabi-v7a/libmsync_uniffi.so" "${JNI_DIR}/armeabi-v7a/libmsync_uniffi.so"
echo "Verified & installed Rust msync-core ${TAG} Android UniFFI libs:"
ls -lh "${JNI_DIR}"/*/libmsync_uniffi.so

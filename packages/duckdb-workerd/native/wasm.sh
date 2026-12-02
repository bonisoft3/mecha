#!/usr/bin/env bash
set -euo pipefail

WASM_SRC="$1"
RAPIDJSON_SRC="$2"
CORE_DIR="$3"
CMAKE_DIR="$4"
NINJA_ARCHIVE="$5"
OUT_DIR="$6"

source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

NINJA_DIR=/tmp/ninja
BUILD_DIR=/tmp/build-wasm
rm -rf "$BUILD_DIR" "$OUT_DIR"
mkdir -p "$BUILD_DIR" "$OUT_DIR" native-cmake
setup_build_tools "$CMAKE_DIR" "$NINJA_ARCHIVE" "$NINJA_DIR"

patch -p1 --batch -d "$WASM_SRC" -i "$PWD/native/filesystem.patch"
cp native/workerd-wasm.cmake native-cmake/CMakeLists.txt

PREFIX_FLAGS="-ffile-prefix-map=/src=/duckdb-native -ffile-prefix-map=$PWD=/duckdb-native -ffile-prefix-map=$BUILD_DIR=/duckdb-native -fdebug-prefix-map=/src=/duckdb-native -fdebug-prefix-map=$PWD=/duckdb-native -fdebug-prefix-map=$BUILD_DIR=/duckdb-native"
emcmake cmake -S native-cmake -B "$BUILD_DIR" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_MAKE_PROGRAM="$NINJA_DIR/ninja" \
  -DCMAKE_C_FLAGS="$PREFIX_FLAGS" \
  -DCMAKE_C_FLAGS_RELEASE="-Oz" \
  -DCMAKE_CXX_FLAGS="$PREFIX_FLAGS" \
  -DCMAKE_CXX_FLAGS_RELEASE="-Oz" \
  -DDUCKDB_WASM_LIB_DIR="$WASM_SRC/lib" \
  -DDUCKDB_CORE_DIR="$PWD/$CORE_DIR" \
  -DRAPIDJSON_DIR="$RAPIDJSON_SRC"

cmake --build "$BUILD_DIR" --target duckdb_wasm --parallel 1

python3 - "$BUILD_DIR/duckdb_wasm.wasm" "$BUILD_DIR" <<'PY'
import sys
data = open(sys.argv[1], "rb").read()
if not data.startswith(b"\x00asm\x01\x00\x00\x00"):
    raise SystemExit("Invalid WebAssembly magic header")
build_dir = sys.argv[2].encode()
if build_dir in data:
    raise SystemExit(f"WASM embeds ephemeral build directory: {sys.argv[2]}")
PY

cp "$BUILD_DIR/duckdb_wasm.wasm" "$OUT_DIR/duckdb.wasm"
sha256sum "$OUT_DIR/duckdb.wasm" | cut -d' ' -f1 > "$OUT_DIR/duckdb.wasm.sha256"
cp "$BUILD_DIR/duckdb_wasm.js" "$OUT_DIR/native-glue.js"
rm -rf "$BUILD_DIR" "$NINJA_DIR" native-cmake

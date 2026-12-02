#!/usr/bin/env bash
set -euo pipefail

DUCKDB_SRC="$1"
NANOARROW_SRC="$2"
ARROW_NANOARROW_SRC="$3"
WASM_SRC="$4"
CMAKE_DIR="$5"
NINJA_ARCHIVE="$6"
OUT_DIR="$7"
DUCKDB_VERSION="$8"
DUCKDB_COMMIT="$9"

source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

NINJA_DIR=/tmp/ninja
rm -rf /tmp/build-core "$OUT_DIR"
mkdir -p /tmp/build-core "$OUT_DIR/lib" "$OUT_DIR/include"
setup_build_tools "$CMAKE_DIR" "$NINJA_ARCHIVE" "$NINJA_DIR"

patch -p1 --batch -d "$DUCKDB_SRC" -i "$WASM_SRC/patches/duckdb/extension_provider_without_extension_directory.patch"
patch -p1 --batch -d "$DUCKDB_SRC" -i "$WASM_SRC/patches/duckdb/wasm_files_are_private.patch"
patch -p1 --batch -d "$NANOARROW_SRC" -i "$WASM_SRC/patches/duckdb-nanoarrow/duckdb_v2.0.0-alpha44357.patch"

PREFIX_FLAGS="-ffile-prefix-map=/src=/duckdb-native -ffile-prefix-map=$PWD=/duckdb-native -ffile-prefix-map=/tmp/build-core=/duckdb-native -fdebug-prefix-map=/src=/duckdb-native -fdebug-prefix-map=$PWD=/duckdb-native -fdebug-prefix-map=/tmp/build-core=/duckdb-native"
COMMON_FLAGS="-DNDEBUG -fwasm-exceptions -sUSE_PTHREADS=0 -DDUCKDB_NO_THREADS=1"
C_FLAGS="$PREFIX_FLAGS $COMMON_FLAGS"
CXX_FLAGS="$PREFIX_FLAGS -std=c++17 -DDUCKDB_WASM=1 -DFSST_MUST_ALIGN -DDISABLE_EXTENSION_LOAD=1 $COMMON_FLAGS -DWEBDB_FAST_EXCEPTIONS=1 -DDUCKDB_CUSTOM_PLATFORM=wasm_eh -Wno-unqualified-std-cast-call -DDUCKDB_DEBUG_NO_SAFETY -DDUCKDB_FROM_DUCKDB_WASM"

emcmake cmake -S "$DUCKDB_SRC" -B /tmp/build-core -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_STANDARD=17 \
  -DCMAKE_C_FLAGS="$C_FLAGS" \
  -DCMAKE_C_FLAGS_RELEASE="-Oz" \
  -DCMAKE_CXX_FLAGS="$CXX_FLAGS" \
  -DCMAKE_CXX_FLAGS_RELEASE="-Oz" \
  -DCMAKE_MAKE_PROGRAM="$NINJA_DIR/ninja" \
  -DPython3_EXECUTABLE="$EMSDK_PYTHON" \
  -DCMAKE_INSTALL_PREFIX="$OUT_DIR" \
  -DBUILD_EXTENSIONS="core_functions" \
  -DENABLE_JEMALLOC=OFF \
  -DBUILD_SHELL=FALSE \
  -DBUILD_UNITTESTS=FALSE \
  -DSTATICALLY_LINK_EXTENSIONS=core_functions \
  -DDUCKDB_CAPABILITIES=none \
  -DENABLE_BUILTIN_HTTPLIB=OFF \
  -DDUCKDB_EXPLICIT_VERSION="v${DUCKDB_VERSION}" \
  -DOVERRIDE_GIT_DESCRIBE="v${DUCKDB_VERSION}-0-g${DUCKDB_COMMIT:0:10}" \
  -DDUCKDB_EXPLICIT_PLATFORM=wasm_eh \
  -DDUCKDB_EXTENSION_CONFIGS="$PWD/native/extension_config_workerd.cmake" \
  -DDUCKDB_NANOARROW_DIR="$NANOARROW_SRC" \
  -DFETCHCONTENT_SOURCE_DIR_NANOARROW="$ARROW_NANOARROW_SRC" \
  -DNANOARROW_IPC_COMPRESSION=OFF \
  -DUSE_WASM_THREADS=FALSE \
  -DSMALLER_BINARY=1 \
  -DSMALLER_BINARY_EXCEPT=between_select

NPROCS="$(nproc)"
[ "$NPROCS" -gt 8 ] && NPROCS=8
cmake --build /tmp/build-core \
  --target duckdb_static core_functions_extension json_extension icu_extension parquet_extension nanoarrow_extension \
  --parallel "$NPROCS"

# Stage public/internal headers and all built static archives without invoking loadable extension install rules.
cp -R "$DUCKDB_SRC/src/include/." "$OUT_DIR/include/"
if [ -d /tmp/build-core/src/include ]; then
  cp -R /tmp/build-core/src/include/. "$OUT_DIR/include/"
fi
mapfile -t archives < <(find /tmp/build-core -name '*.a' ! -name '*loadable*' | sort)
dups="$(printf '%s\n' "${archives[@]}" | xargs -n1 basename | sort | uniq -d)"
if [ -n "$dups" ]; then
  echo "Duplicate static archive basenames: $dups" >&2
  exit 1
fi
cp "${archives[@]}" "$OUT_DIR/lib/"

cp -R "$DUCKDB_SRC/third_party/utf8proc/include" "$OUT_DIR/include/utf8proc"
mkdir -p "$OUT_DIR/include/re2" "$OUT_DIR/include/fmt_inc" "$OUT_DIR/include/nanoarrow"
cp -R "$DUCKDB_SRC/third_party/mbedtls/include/." "$OUT_DIR/include/"
cp -R "$DUCKDB_SRC/third_party/re2/." "$OUT_DIR/include/re2/"
cp -R "$DUCKDB_SRC/third_party/fmt/include/." "$OUT_DIR/include/fmt_inc/"
cp -R "$ARROW_NANOARROW_SRC/src/nanoarrow/." "$OUT_DIR/include/nanoarrow/"
cp -R /tmp/build-core/_deps/nanoarrow-build/src/nanoarrow/. "$OUT_DIR/include/nanoarrow/"

for required in \
  libduckdb_static.a \
  libcore_functions_extension.a \
  libjson_extension.a \
  libicu_extension.a \
  libparquet_extension.a \
  libnanoarrow_extension.a \
  libnanoarrow_ipc_static.a \
  libnanoarrow_static.a \
  libflatccrt.a; do
  if [ ! -f "$OUT_DIR/lib/$required" ]; then
    echo "Missing required archive: $OUT_DIR/lib/$required" >&2
    exit 1
  fi
done
rm -rf /tmp/build-core "$NINJA_DIR"

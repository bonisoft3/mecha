export LC_ALL=C
export LANG=C
export CCACHE_DISABLE=1
export BINARYEN_CORES=1
# Pin libm dispatch and Binaryen so x86_64 hosts produce byte-identical archives.
export GLIBC_TUNABLES="glibc.cpu.hwcaps=-AVX,-AVX2,-FMA,-FMA4,-AVX512F,-AVX512VL,-AVX512BW,-AVX512DQ"
export SOURCE_DATE_EPOCH=1782104575
export EMSDK=/emsdk
export EM_CONFIG=/emsdk/.emscripten
export EMSDK_PYTHON=/usr/bin/python3
export EM_CACHE=/emsdk/upstream/emscripten/cache

setup_build_tools() {
  local cmake_dir="$1"
  local ninja_archive="$2"
  local ninja_dir="$3"
  rm -rf "$ninja_dir"
  mkdir -p "$ninja_dir"
  unzip -oq "$ninja_archive" -d "$ninja_dir"
  chmod +x "$ninja_dir/ninja"
  export PATH="$cmake_dir/bin:$ninja_dir:/emsdk/upstream/emscripten:$PATH"
}

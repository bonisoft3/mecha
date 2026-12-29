#!/bin/sh
# Rebuilds near.wasm from near.fut and main.c: Futhark 0.29.1's c backend as a
# library, linked by zig 0.17.1 for wasm32-wasi.
set -eu
cd "$(dirname "$0")"
futhark c --library -o near near.fut
zig cc -target wasm32-wasi -O3 -s -o near.wasm near.c main.c -lm
rm near.c near.h near.json

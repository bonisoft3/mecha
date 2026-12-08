// A WASI command around near.fut's near_block, as mecha's wasm jobs run it:
// stdin {"fronts": [[byte, ...], ...], "lo": i, "rows": k}, stdout
// [[i, j, distance], ...]. Any other stdin exits 1 naming what it expected.

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "near.h"

// read(2) and write(2) rather than stdio: stdio asks fd_fdstat_get, which
// mecha's WASI host (services/compute/wasi.ts) does not provide.

static void out(int fd, const char *s, size_t n) {
  while (n > 0) {
    ssize_t w = write(fd, s, n);
    if (w <= 0) exit(2);
    s += w;
    n -= w;
  }
}

static char *in, *start;

static void fail(const char *what) {
  char line[160];
  out(2, line, snprintf(line, sizeof line, "near: expected %s at byte %ld\n", what, (long) (in - start)));
  exit(1);
}

static void skip(void) {
  while (*in == ' ' || *in == '\n' || *in == '\r' || *in == '\t') in++;
}

static void expect(char c) {
  skip();
  if (*in != c) {
    char what[4] = {'\'', c, '\'', 0};
    fail(what);
  }
  in++;
}

static int comma(void) {
  skip();
  if (*in != ',') return 0;
  in++;
  return 1;
}

static int64_t integer(void) {
  skip();
  char *end;
  long long v = strtoll(in, &end, 10);
  if (end == in) fail("an integer");
  in = end;
  return v;
}

static void *grow(void *p, size_t *cap, size_t need, size_t size) {
  if (need <= *cap) return p;
  *cap = need * 2;
  p = realloc(p, *cap * size);
  if (p == NULL) fail("memory");
  return p;
}

int main(void) {
  size_t len = 0, cap = 1 << 16;
  char *text = malloc(cap);
  for (ssize_t got; (got = read(0, text + len, cap - len - 1)) > 0;) {
    len += got;
    text = grow(text, &cap, len + 2, 1);
  }
  text[len] = 0;
  in = start = text;

  uint8_t *bytes = NULL;
  int64_t *offsets = NULL, *lengths = NULL, lo = -1, rows = -1, n = 0, nbytes = 0;
  size_t bcap = 0, fcap = 0, lcap = 0;
  int fronts = 0;
  expect('{');
  do {
    expect('"');
    char *key = in;
    while (*in && *in != '"') in++;
    size_t klen = in - key;
    expect('"');
    expect(':');
    if (klen == 2 && !strncmp(key, "lo", 2)) lo = integer();
    else if (klen == 4 && !strncmp(key, "rows", 4)) rows = integer();
    else if (klen == 6 && !strncmp(key, "fronts", 6)) {
      fronts = 1;
      expect('[');
      skip();
      if (*in != ']') do {
        offsets = grow(offsets, &fcap, n + 1, sizeof *offsets);
        lengths = grow(lengths, &lcap, n + 1, sizeof *lengths);
        offsets[n] = nbytes;
        expect('[');
        skip();
        if (*in != ']') do {
          int64_t b = integer();
          if (b < 0 || b > 255) fail("a byte");
          bytes = grow(bytes, &bcap, nbytes + 1, 1);
          bytes[nbytes++] = (uint8_t) b;
        } while (comma());
        expect(']');
        lengths[n] = nbytes - offsets[n];
        n++;
      } while (comma());
      expect(']');
    } else fail("one of \"fronts\", \"lo\", \"rows\"");
  } while (comma());
  expect('}');
  if (!fronts || lo < 0 || rows < 0) fail("\"fronts\", \"lo\" and \"rows\"");

  struct futhark_context_config *cfg = futhark_context_config_new();
  struct futhark_context *ctx = futhark_context_new(cfg);
  struct futhark_u8_1d *b = futhark_new_u8_1d(ctx, bytes, nbytes);
  struct futhark_i64_1d *o = futhark_new_i64_1d(ctx, offsets, n);
  struct futhark_i64_1d *l = futhark_new_i64_1d(ctx, lengths, n);
  struct futhark_i32_1d *result;
  if (futhark_entry_near_block(ctx, &result, b, o, l, lo, rows) != 0 || futhark_context_sync(ctx) != 0) {
    char *error = futhark_context_get_error(ctx);
    out(2, error, strlen(error));
    return 1;
  }
  int64_t m = futhark_shape_i32_1d(ctx, result)[0];
  int32_t *triples = malloc((m ? m : 1) * sizeof *triples);
  futhark_values_i32_1d(ctx, result, triples);
  futhark_context_sync(ctx);
  // At most 37 bytes a triple: "[" three 11-byte i32s "," "," "]" ",".
  char *json = malloc(m / 3 * 37 + 3), *at = json;
  *at++ = '[';
  for (int64_t k = 0; k < m; k += 3)
    at += sprintf(at, "%s[%d,%d,%d]", k ? "," : "", triples[k], triples[k + 1], triples[k + 2]);
  *at++ = ']';
  out(1, json, at - json);
  return 0;
}

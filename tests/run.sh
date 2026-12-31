#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
bin=$(mktemp ./tests/regression.XXXXXX)
trap 'rm -f "$bin"' EXIT
# Discard unused CSS parser entry points so no SDK tokenizer is needed.
"${CC:-cc}" -std=c99 -Wall -Wextra -ffunction-sections -Wl,--gc-sections \
  tests/regression.c css/grid.c text_input.c -lm -o "$bin"
"$bin"
# Exercise the full cascade against the owning SDK headers.
"${CC:-cc}" -std=c99 -D_GNU_SOURCE -I.. -I. -I../.. -Wall -Wextra \
  -ffunction-sections -fdata-sections -Wl,--gc-sections \
  tests/css_regression.c css/*.c html/css_host.c -lm -o "$bin"
"$bin"

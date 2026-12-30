#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
bin=$(mktemp ./tests/regression.XXXXXX)
trap 'rm -f "$bin"' EXIT
# Discard unused CSS parser entry points so no SDK tokenizer is needed.
"${CC:-cc}" -std=c99 -Wall -Wextra -ffunction-sections -Wl,--gc-sections \
  tests/regression.c css/grid.c text_input.c -lm -o "$bin"
"$bin"

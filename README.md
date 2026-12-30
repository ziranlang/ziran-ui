# Ziran UI

Run the headless regression tests from this repository’s root on Linux.

```sh
sh tests/run.sh
```

The script needs a C99 compiler (`CC` defaults to `cc`), libm, `mktemp` and a
linker supporting `--gc-sections`. It compiles the grid and text input sources
directly and removes the temporary executable on exit. No SDK build, display or
font installation is required.

The tests check sparse and dense grid placement, fractional track sizing with
minimum widths and gaps, and UTF-8 selection replacement under a UTF-16 limit.
They also check the selection after undo, redo and backspace. A successful run
exits silently with status zero.

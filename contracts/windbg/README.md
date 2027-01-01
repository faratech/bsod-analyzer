# Crash signal contract

Copy of what the analysis server promises to put in `result.ai_signal`:

- `windbg-crash-signal-v1.schema.json`: every field of the signal.
- `examples/`: analysis output with the signal the server builds from it. Names, times and paths are made up.

`tests/windbgContract.test.mjs` checks that the site reads these signals correctly. Do not edit the
files here: change them in the server repository, whose tests check that it produces them, and copy
them over.

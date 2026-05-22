# pi-read-coverage

A project-local [pi](https://github.com/earendil-works/pi-coding-agent) extension that wraps the built-in `read` tool and reports exactly how much of each text file was exposed to the model.

## What it does

- Overrides pi's built-in `read` tool for the current repo only.
- Delegates to the original `read` implementation, so normal file reading behavior is preserved.
- Computes exact read coverage for every text file read:
  - delivered lines / total lines
  - delivered bytes / total bytes
  - per-call percentage
  - cumulative unique line coverage across repeated reads
- Accounts for `offset` / `limit` reads and pi's built-in truncation limits.
- Shows coverage in the read tool result, including whether output was truncated.
- Appends a concise `Read coverage this turn` summary to the assistant's final response.
- Adds a `/read-coverage` command that reports cumulative tracked reads for the session.

## Why

When working in a codebase, it is easy for an agent to say it has "read" a file even when only a truncated slice was actually loaded into context. This extension makes that visible by reporting exact per-file coverage and cumulative coverage after each turn.

## Example output

```text
---
_Read coverage this turn:_
• src/index.ts: 100% (272/272 lines 1-272)
• README.md: 45.3% (200/441 lines 1-200)
```

The read tool result also shows line and byte coverage, plus a cumulative percentage when the same file is read in multiple chunks.

## Installation

Copy `read-coverage.ts` into a repo-local pi extensions directory:

```text
.pi/extensions/read-coverage.ts
```

Then start pi in that repository. The extension is loaded for that project and replaces the local `read` tool with the coverage-aware wrapper.

## Notes

- Image reads and failed reads keep the original read tool behavior.
- Coverage is tracked by unique line ranges, so rereading the same lines does not inflate cumulative coverage.
- The extension is intentionally project-local; it is useful when you want auditable evidence of what files and line ranges the agent actually saw.

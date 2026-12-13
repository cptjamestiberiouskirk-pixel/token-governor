# Token Governor for Antigravity

Token Governor is a standalone, zero-dependency Antigravity plugin that cuts cumulative input tokens by 60-80% across Windows, macOS, and Linux workspaces (Node.js 22+, with ReFS Dev Drive / NTFS and PowerShell 7 `pwsh` installer support on Windows 11) without downgrading models, weakening permission prompts, or interfering with `trailmark-antigravity`.

## Architecture

The repository separates development and verification tooling at the root from the clean runtime bundle inside `plugins/token-governor/` so `agy plugin install` copies only runtime plugin assets into `~/.gemini/config/plugins/token-governor/`:

```text
token-governor/
|-- .github/
|   |-- dependabot.yml                       # Monthly GitHub Actions update checks
|   +-- workflows/
|       +-- tests.yml                        # Secret-free Ubuntu/Windows Node 22/24/26 CI
|-- .gitattributes                           # Enforces CRLF checkout on install.ps1
|-- .gitignore
|-- LICENSE                                  # MIT License
|-- README.md
|-- install.ps1                              # PowerShell 7 verifier & installer (CRLF)
|-- tests/
|   +-- token-governor.test.js               # Zero-dependency node --test suite
+-- plugins/
    +-- token-governor/                      # Shippable Antigravity plugin bundle
        |-- plugin.json
        |-- hooks.json                       # Root-level plugin lifecycle hooks
        |-- README.md
        |-- assets/
        |   +-- logo.svg
        |-- rules/
        |   +-- AGENTS.md                    # < 3 KB always-on routing & sandbox rule
        |-- agents/
        |   |-- lean-worker.md               # MCP-free coding & verification subagent
        |   +-- lean-auditor.md              # MCP-free read-only review subagent
        +-- scripts/
            +-- token-governor.js            # Fast (< 120 ms) Node.js hook engine
```

## Key Safeguards & Thresholds

1. **Zero Permission Loosening (`--pre-read`)**:
   - Returns `{"decision": "allow"}` only when every directory ancestor from drive root to target is free of symlinks/junctions (`fs.lstatSync`), `fs.fstatSync` confirms a regular file with `nlink <= 1` matching `(dev, ino)`, and `fs.realpathSync.native(target)` lies strictly inside `workspacePaths`.
   - Falls back to `{"decision": "ask"}` for external files, missing paths, symlinks, directory junctions, multi-hardlink files (`nlink > 1`), and malformed/network/device paths so Antigravity's native prompt and `"Always Allow"` cache stay intact.
   - Never hooks `run_command` in `PreToolUse` and never sets `PostToolUse` `overwriteResult`.

2. **Two-Phase SHA-256 Duplicate-Read Prevention (`--pre-read` + `--post-read`)**:
   - Hashes regular files `<= 5 MB` (both text and binary/media) and keys reads by `(normRealpath, StartLine, EndLine, ByteOffset, sha256)`.
   - `--pre-read` records a 15-second `pending` reservation (blocking duplicate parallel reads in the same batch) and denies repeats of `confirmed` unchanged ranges.
   - `--post-read` promotes `pending` entries to `confirmed` only when `!payload.error`, and rolls back `pending` entries on any error or user denial so retries are never poisoned. Modifying even 1 byte on disk changes the SHA-256 digest and immediately permits re-reading.

3. **Role-Aware Large-File Range Gate (`--pre-read`)**:
   - Identifies Coordinator vs Subagent sessions by scanning top-level JSONL records in the opening `512 KB` (`64 KB` streaming chunks) of `transcript_full.jsonl` for `"source": "USER_EXPLICIT"` before the first `"type": "PLANNER_RESPONSE"` (sizing the header window above `SessionStart` handoff injections while ignoring escaped text inside prompt bodies).
   - **Coordinator**: text files `<= 32,000` bytes pass unbounded; text files `> 32,000` bytes require explicit `StartLine` and `EndLine` with `1 <= StartLine <= EndLine` and span `<= 600` lines.
   - **Subagents**: text files `<= 36,000` bytes pass unbounded; text files `> 36,000` bytes require explicit `StartLine` and `EndLine` with span `<= 800` lines.
   - Non-rangeable binary and media formats (`.png`, `.webp`, `.pdf`, `.zip`, or files with a `0x00` byte in the first `8 KB`) are exempt from line-range requirements while `.svg` remains range-gated as XML text.

4. **Debounced Write-Before-Inject Context Firewall (`--pre-invocation`)**:
   - Scans the tail of `transcript_full.jsonl` (`256 KB`, fallback `1 MB`) for live context token totals and `# Resuming from a compaction` `CHECKPOINT` steps (ignoring `# Browser Session Checkpoint`).
   - Persists state under `<artifactDirectoryPath>/scratch/.token-governor-<conversationId>.json` via cross-process lockfile + atomic temp-file rename **before** emitting `injectSteps`; if state cannot be persisted, emits `{}` so notices can never loop across tool calls.
   - Threshold buckets: Coordinator `80,000` tokens (soft delegation guidance), Coordinator `135,000` tokens (hard orchestrator firewall below the Tier-1 TPM ceiling), and Subagent `135,000` tokens (stage-split wrap-up guidance). Resets automatically once per compaction or when context drops below `65,000` tokens.

5. **Cold-Coordinator Inline Gate, Single-Owner Delegation & Lean Subagents (`AGENTS.md`, `lean-worker`, `lean-auditor`)**:
   - Keeps cold-Coordinator work (`< 60K` context, `<= 5` turns, `< 45K` tokens / `~160 KB` of file/tool output) inline using parallel batched `read_file` calls (`<= 600`-line spans), reserving subagent delegation for `>= 60K` Coordinator context, `>= 45K` tokens of data, or multi-stage (`edit + test + review`, `>= 6` turns) workflows.
   - Enforces Single-Owner Delegation: once `lean-auditor` or `lean-worker` returns tool-verified `file:line` evidence, the Coordinator does not re-read the audited or edited files (at most 1 bounded spot-check if an ambiguity or contradiction exists).
   - Sheds MCP server schemas and orchestration catalogs on child tasks (`~14.7K-16.8K` Turn-1 header vs `~25.8K+` on `self`) while preserving `Model: "inherit"` and `send_message` reporting.

## Installation & Verification

### Cross-Platform (`agy` CLI on Windows, macOS, and Linux, Node.js 22+)

Clone the repository and install the runtime plugin bundle from `./plugins/token-governor`:

```sh
git clone https://github.com/cptjamestiberiouskirk-pixel/token-governor.git
cd token-governor
agy plugin validate ./plugins/token-governor --strict
agy plugin install ./plugins/token-governor
```

### Windows PowerShell 7 (`pwsh`) Verifier & Lock-Resilient Installer

From the repository root on Windows:

Validate and install (or update after editing repo files) globally into `~/.gemini/config/plugins/token-governor`:

```powershell
pwsh -NoProfile -File ./install.ps1 -Install
```

Run read-only tests and strict `agy plugin validate` checks (default mode):

```powershell
pwsh -NoProfile -File ./install.ps1 -Check
```

Uninstall the global plugin:

```powershell
pwsh -NoProfile -File ./install.ps1 -Uninstall
```

### Automated Test Suite

Run the zero-dependency unit and integration test suite directly on any platform:

```sh
node --test ./tests/token-governor.test.js
```

On GitHub, `.github/workflows/tests.yml` runs on `pull_request` and `push` to `main` across `ubuntu-latest` and `windows-latest` on Node.js 22, 24, and 26 (`permissions: contents: read`, SHA-pinned Actions, no secrets), verifying pure ASCII (`<= 0x7F`) across all tracked files, strict `CRLF` line endings on `install.ps1`, and the `node --test` suite.

## Security review

Send changes through pull requests. When the ChatGPT Codex connector has access to this repository, it runs its code review and security review on each PR; request a new round with a PR comment `@codex review` or `@codex security review`.

## Troubleshooting

- **Windows directory-watcher lock & `.install-*` staging during `agy plugin install`**:
  While Antigravity IDE (`language_server.exe`) is open, its `ReadDirectoryChangesW` watcher can block `agy plugin install` from renaming `~/.gemini/config/plugins/token-governor`. `install.ps1 -Install` handles this automatically: after passing `agy plugin validate --strict --json`, it temporarily disables `token-governor`, falls back to an atomic in-place file sync when `token-governor` is already registered at non-reparse `~/.gemini/config/plugins/token-governor`, cleans up any leftover `.install-*` staging folders, re-enables the plugin in `finally`, and verifies the active version via `agy plugin list --json`. If a manual `agy plugin install` call ever leaves a stale staging folder behind:
  ```powershell
  Remove-Item -Path "$HOME\.gemini\config\plugins\.install-*" -Recurse -Force
  pwsh -NoProfile -File ./install.ps1 -Install
  ```
- **`NoDefaultCurrentDirectoryInExePath` hardening**:
  `token-governor.js` sets `process.env.NoDefaultCurrentDirectoryInExePath = '1'` on startup. To enforce the same protection across Windows `cmd /c` parent shells at user scope:
  ```powershell
  [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')
  ```

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Jim Burke.

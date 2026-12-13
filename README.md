# Token Governor for Antigravity

Token Governor is a standalone, zero-dependency Antigravity plugin that cuts cumulative input tokens by 60-80% across Windows 11 workspaces (ReFS Dev Drive and NTFS, PowerShell 7 `pwsh`, Node.js 20+) without downgrading models, weakening permission prompts, or interfering with `trailmark-antigravity`.

## Architecture

The repository separates development and verification tooling at the root from the clean runtime bundle inside `plugins/token-governor/` so `agy plugin install` copies only runtime plugin assets into `~/.gemini/config/plugins/token-governor/`:

```text
token-governor/
|-- .github/
|   +-- workflows/
|       +-- codex-security.yml               # Hardened Codex / Daybreak security scan
|-- .gitignore
|-- README.md
|-- install.ps1                              # PowerShell 7 verifier & installer (CRLF)
|-- scripts/
|   +-- codex-security-gh.ps1                # GitHub Environment setup & scan watcher (CRLF)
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
   - **Coordinator**: text files `<= 24,000` bytes pass unbounded; text files `> 24,000` bytes require explicit `StartLine` and `EndLine` with `1 <= StartLine <= EndLine` and span `<= 400` lines.
   - **Subagents**: text files `<= 36,000` bytes pass unbounded; text files `> 36,000` bytes require explicit `StartLine` and `EndLine` with span `<= 800` lines.
   - Non-rangeable binary and media formats (`.png`, `.webp`, `.pdf`, `.zip`, or files with a `0x00` byte in the first `8 KB`) are exempt from line-range requirements while `.svg` remains range-gated as XML text.

4. **Debounced Write-Before-Inject Context Firewall (`--pre-invocation`)**:
   - Scans the tail of `transcript_full.jsonl` (`256 KB`, fallback `1 MB`) for live context token totals and `# Resuming from a compaction` `CHECKPOINT` steps (ignoring `# Browser Session Checkpoint`).
   - Persists state under `<artifactDirectoryPath>/scratch/.token-governor-<conversationId>.json` via cross-process lockfile + atomic temp-file rename **before** emitting `injectSteps`; if state cannot be persisted, emits `{}` so notices can never loop across tool calls.
   - Threshold buckets: Coordinator `80,000` tokens (soft delegation guidance), Coordinator `135,000` tokens (hard orchestrator firewall below the Tier-1 TPM ceiling), and Subagent `135,000` tokens (stage-split wrap-up guidance). Resets automatically once per compaction or when context drops below `65,000` tokens.

5. **Pre-Bundled Lean Subagents (`lean-worker` & `lean-auditor`)**:
   - Sheds MCP server schemas and orchestration catalogs on child tasks (`~16.0K-16.8K` Turn-1 header vs `~25.8K+` on `self`) while preserving `Model: "inherit"` and `send_message` reporting.

## Usage (PowerShell 7 `pwsh`)

Run read-only tests and strict `agy plugin validate` checks (default mode):

```powershell
pwsh -NoProfile -File "E:\Code\token-governor\install.ps1" -Check
```

Validate and install (or update after editing repo files) globally into `~/.gemini/config/plugins/token-governor`:

```powershell
pwsh -NoProfile -File "E:\Code\token-governor\install.ps1" -Install
```

Uninstall the global plugin:

```powershell
pwsh -NoProfile -File "E:\Code\token-governor\install.ps1" -Uninstall
```

Run the unit and integration test suite directly:

```powershell
node --test "E:\Code\token-governor\tests\token-governor.test.js"
```

## Codex & Daybreak Security Scanning (GitHub Actions)

`.github/workflows/codex-security.yml` runs `@openai/codex-security@0.13.0` on `ubuntu-24.04` using the same supply-chain and secret-isolation pattern as Trailmark's Claude Code `auto-review.yml` workflow:

- **Branch-locked GitHub Environment (`codex-security`)**: Credentials live inside the `codex-security` environment, which is restricted to `main` **before** any secret is uploaded so branch/PR edits cannot exfiltrate credentials.
- **Subscription OAuth or API Key**: Supports either `CODEX_AUTH_JSON_B64` (base64-encoded `~/.codex/auth.json` from a ChatGPT/Codex login, matching Claude Code's subscription OAuth token workflow) or `CODEX_SECURITY_API_KEY` (an OpenAI API key).
- **Daybreak selection**: `cyber_access_program: auto` (default) checks your credentials' catalog and automatically prefers `daybreak_blue` when available (falling back to `standard`), or you can explicitly select `daybreak_blue`, `standard`, or `daybreak_red` on dispatch.

Check current GitHub Environment and scan status (read-only default):

```powershell
pwsh -NoProfile -File "E:\Code\token-governor\scripts\codex-security-gh.ps1"
```

Create/lock the `codex-security` environment to `main`, upload your local `~/.codex/auth.json` as `CODEX_AUTH_JSON_B64`, trigger a scan, and watch results:

```powershell
pwsh -NoProfile -File "E:\Code\token-governor\scripts\codex-security-gh.ps1" -ConfigureEnvironment -RunAndWatch
```

## Troubleshooting

- **Transient Windows `.install-*` folder lock during `agy plugin install`**:
  If an antivirus scanner or open handle briefly blocks directory rename under `~/.gemini/config/plugins/`, remove stale staging folders and re-run `-Install`:
  ```powershell
  Remove-Item -Path "$HOME\.gemini\config\plugins\.install-*" -Recurse -Force
  pwsh -NoProfile -File "E:\Code\token-governor\install.ps1" -Install
  ```
- **`NoDefaultCurrentDirectoryInExePath` hardening**:
  `token-governor.js` sets `process.env.NoDefaultCurrentDirectoryInExePath = '1'` on startup. To enforce the same protection across Windows `cmd /c` parent shells at user scope:
  ```powershell
  [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')
  ```

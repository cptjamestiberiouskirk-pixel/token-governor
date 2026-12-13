# Token Governor Plugin Reference

Token Governor is a zero-dependency Antigravity plugin that reduces cumulative input token consumption by 60-80% across Windows, macOS, and Linux workspaces while preserving `Model: "inherit"`, native permission prompts, terminal sandbox boundaries, and coexistence with `trailmark-antigravity`.

## Bundled Components

- `hooks.json` + `scripts/token-governor.js`:
  - **`PreToolUse` (`read_file`, `view_file`)**:
    - Preserves native permission prompts (`"allow"` only for plain single-hardlink regular files strictly inside `workspacePaths` with zero symlink or directory-junction ancestors; `"ask"` for external, missing, symlinked, or multi-hardlink paths).
    - Blocks duplicate unchanged reads (`<= 5 MB`) via a two-phase SHA-256 content and range ledger (`(normRealpath, StartLine, EndLine, ByteOffset, sha256)`).
    - Enforces bounded `[StartLine, EndLine]` spans on large text files (`> 32,000` bytes / max `600` lines in Coordinator sessions; `> 36,000` bytes / max `800` lines in Subagent sessions), exempting non-rangeable binary and media formats while keeping `.svg` range-gated as XML text.
  - **`PostToolUse` (`read_file`, `view_file`)**:
    - Always emits `{}` (never sets `overwriteResult`).
    - Promotes pending read reservations to `confirmed` when `error` is empty, and deletes pending reservations when `error` is non-empty so declined or failed reads never block retries.
  - **`PreInvocation`**:
    - Monitors live context size from `transcript_full.jsonl` and injects one debounced system notice per threshold bucket using strict Write-Before-Inject persistence (`80K` soft delegation notice and `135K` hard orchestrator firewall in Coordinator sessions; `135K` stage-split notice in Subagent sessions).
    - Automatically resets duplicate-read and threshold state once after each `# Resuming from a compaction` `CHECKPOINT` record.
- `agents/lean-worker.md`: MCP-free implementation, editing, and verification worker subagent (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `send_message`).
- `agents/lean-auditor.md`: MCP-free read-only code, diff, and documentation review subagent (`read_file`, `run_command`, `send_message`).
- `rules/AGENTS.md`: Concise (`< 3 KB`) always-on routing, Single-Owner Delegation (inline `<= 5` turns and `< 45K` tokens when Coordinator context is `< 60K`; no duplicate Coordinator re-reads after subagent `file:line` verification), and Windows sandbox discipline rule.

## Installing or Syncing Edits From Source

`agy plugin install` copies `plugins/token-governor/` into `~/.gemini/config/plugins/token-governor/`. From the repository root, install or update the global plugin on Windows, macOS, or Linux:

```sh
agy plugin install ./plugins/token-governor
```

On Windows with PowerShell 7 (`pwsh`), `install.ps1 -Install` runs the full ASCII/CRLF, `node --test`, and `agy plugin validate --strict` suite first and automatically handles active IDE directory-watcher locks:

```powershell
pwsh -NoProfile -File ./install.ps1 -Install
```

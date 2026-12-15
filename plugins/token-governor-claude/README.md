# Token Governor for Claude Code and Claude Desktop

Token Governor (`v0.2.0`) cuts cumulative input tokens in **Claude Code** (`claude` CLI and IDE extensions) and the **Claude Desktop "Code" tab** on Windows, macOS, and Linux. It uses only built-in Node.js 22+ `node:*` modules (zero `npm` dependencies, zero background servers, zero network calls), preserves your selected model (`model: inherit`), never weakens Claude Code permission rules (never emits `"permissionDecision": "allow"`), and coexists cleanly with `trailmark`.

> **Note on Claude Desktop tabs:** Plugins, local `Read` hooks, and custom subagents run in the **Claude Code CLI**, IDE integrations, and the **Claude Desktop "Code" tab** (local coding agent runtime). The cloud-only Claude Desktop **"Chat"** tab does not execute local Claude Code plugins or hooks.

## Components Included

- `.claude-plugin/plugin.json`: Claude Code plugin manifest (`token-governor` `v0.2.0`).
- `hooks/hooks.json`, `scripts/run-hook.sh`, and `scripts/token-governor-claude.js`:
  - **Pre-resolution hook launcher (`scripts/run-hook.sh`):** All 6 hooks run via `"shell": "bash"` (`exec /bin/sh "${CLAUDE_PLUGIN_ROOT}/scripts/run-hook.sh" <flag>`, requiring Git Bash on Windows). Before launching Node.js, `run-hook.sh` exports `NoDefaultCurrentDirectoryInExePath=1`, locks `PATH='/usr/bin:/bin'` during utility lookups (`uname`, `cygpath`, `readlink`), walks absolute original `PATH` entries (ignoring empty entries, `.`, relative entries, Windows UNC paths, `$PWD`, `$CLAUDE_PROJECT_DIR`, and any symlinks resolving inside them), falls back to trusted system Node locations if needed, restores original `PATH` before `exec`, and fails open (`{}`) if no safe external `node` binary is found.
  - **`SessionStart` (`--session-start`):** Injects a compact (`< 2.2 KB`) routing guide covering the Cold-Coordinator inline gate (`< 60K` context, `<= 5` turns, `< 45K` tokens via parallel `Read` calls with `limit <= 600` lines), Single-Owner Delegation to `token-governor:lean-worker` and `token-governor:lean-auditor` (`<= 2` concurrent heavy workers returning `<= 650`-token `file:line` digests without full-file Coordinator re-reads), and `> 8 KB` shell log redirection.
  - **`PreToolUse` on `Read` (`--pre-read`):**
    - **Zero permission loosening:** Never outputs `"permissionDecision": "allow"`. Exiting `0` with `{}` passes straight through Claude Code's native `allow`/`ask`/`deny` permission rules.
    - **Role-aware text range guard:** Uses `payload.agent_id` to distinguish Coordinator (`32,000` bytes / `600` lines max `limit`) from Subagents (`36,000` bytes / `800` lines max `limit`). Binary and media files (images, PDFs, archives, fonts, audio/video, executables, WASM, and files with a `0x00` byte in the first `8 KB`) skip line-limit checks, while `.svg` remains range-gated as XML text.
    - **Two-phase SHA-256 duplicate-read ledger (`<= 5 MB`):** Stores per-session state atomically outside git workspaces in `<transcriptDir>/.token-governor-state/` (preferring `agent_transcript_path` inside subagents) using a cross-process `.lock` file (with 2.5s stale-lock eviction) and `wx` temp-file rename, capped at `512` entries. Normalizes `offset: 0`, `offset: 1`, and omitted `offset` to line `1` (`offset < 0` rejected), blocking duplicate reads of unchanged `(realpath, offset, limit, sha256)` ranges while placing a 15-second `pending` reservation.
  - **`PostToolUse` on `Read` (`--post-read`):** Verifies the current on-disk file generation before promoting `pending` reservations to `confirmed` (discarding mismatched or unreadable pending entries and rolling back if `tool_response` reports an error). For the Coordinator, always outputs `{}`. Inside Subagents (`payload.agent_id`), where `UserPromptSubmit` never fires, scans `agent_transcript_path`, derived `<session>/subagents/agent-<agent_id>.jsonl`, or matching `isSidechain: true, agentId` rows on shared `transcript_path`, and uses strict Write-Before-Inject persistence to emit a one-time `135,000`-token stage-split `additionalContext` notice (`{}` on all other calls).
  - **`PostToolUseFailure` on `Read` (`--post-read-failure`):** Rolls back `pending` reservations immediately when a read fails or is declined so retries are never blocked. Always outputs `{}`.
  - **`PreCompact` (`--pre-compact`):** Clears `entries` and `buckets`, increments `compactionCount`, and marks `pendingPreCompact` under lock so post-compaction reads start fresh without being wiped a second time when the subsequent `compact_boundary` flushes.
  - **`UserPromptSubmit` (`--user-prompt`):** Runs for the Coordinator (`{}` for subagents). Scans the tail (`256 KB`, escalating to `1 MB` when needed or when `256 KB` slices between `compact_boundary` and `isCompactSummary`) of `transcript_path` JSONL, adopts or resets once on new `uuid`-keyed `compact_boundary` / `isCompactSummary` markers, merges multi-block assistant turns by `message.id` via field-wise `Math.max` (`!isSidechain`), resets buckets below `65,000` tokens, and uses strict Write-Before-Inject persistence to emit one-time delegation notices at `80,000` and `135,000` Coordinator tokens.
- `agents/lean-worker.md`: Implementation and test verification subagent (`model: inherit`, core file/search/shell tools, `disallowedTools: mcp__*, ToolSearch`).
- `agents/lean-auditor.md`: Read-only code, diff, and documentation audit subagent (`model: inherit`, `Read, Grep, Glob, Bash, PowerShell`, `disallowedTools: mcp__*, ToolSearch`).

## Installation

From a local clone of `token-governor`:

```sh
claude plugin validate .
claude plugin validate ./plugins/token-governor-claude
claude plugin marketplace add .
claude plugin install token-governor@token-governor
```

Or from GitHub directly:

```sh
claude plugin marketplace add cptjamestiberiouskirk-pixel/token-governor
claude plugin install token-governor@token-governor
```

On Windows with PowerShell 7 (`pwsh`):

```powershell
pwsh -NoProfile -File ./install.ps1 -InstallClaude
```

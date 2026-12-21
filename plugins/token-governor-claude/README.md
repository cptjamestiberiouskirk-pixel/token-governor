# Token Governor for Claude Code and Claude Desktop

Token Governor (`v0.3.3`) reduces AI input token use in **Anthropic Claude Code** (`claude` command-line tool / CLI and code editor / IDE extensions) and the **Claude Desktop "Code" tab** on Windows, macOS, and Linux. It uses only built-in Node.js 22+ modules (`node:fs`, `node:os`, `node:path`, `node:crypto`, and `node:perf_hooks`; zero external `npm` packages, zero background programs, and zero network calls), keeps your selected AI model (`model: inherit`), never weakens Claude Code permission prompts (it never returns `"permissionDecision": "allow"`), and runs alongside `trailmark`. A companion bundle for Google Antigravity (`agy`) lives in `plugins/token-governor/`, and the repository root also includes `dashboard.ps1` (and `node ./dashboard/server.js`) for the optional local live savings dashboard covering both Antigravity and Claude Code sessions.

> **Claude Desktop tabs:** Local plugins, `Read` hooks, and custom subagents run in the **Claude Code command-line tool (CLI)**, code editor (IDE) extensions, and the **Claude Desktop "Code" tab**. The cloud-only Claude Desktop **"Chat"** tab does not run local Claude Code plugins or hooks.

## Files Included in This Bundle

- `.claude-plugin/plugin.json`: Claude Code plugin manifest (`token-governor` `v0.3.3`).
- `hooks/hooks.json`, `scripts/run-hook.sh`, and `scripts/token-governor-claude.js`:
  - **Safe Node.js launcher (`scripts/run-hook.sh`):** All 6 hooks run through `"shell": "bash"` (`exec /bin/sh "${CLAUDE_PLUGIN_ROOT}/scripts/run-hook.sh" --pre-read` and similar hook flags, which uses Git Bash on Windows). Before starting Node.js, `run-hook.sh` sets `NoDefaultCurrentDirectoryInExePath=1`, restricts its own shell helper lookups (`uname`, `cygpath`, `readlink`) to `/usr/bin:/bin`, searches your original `PATH` for an absolute `node` or `node.exe` folder outside both the current folder (`$PWD`) and project folder (`$CLAUDE_PROJECT_DIR`) while ignoring empty entries, `.`, relative entries, Windows network share paths (`\\server\share`), and symbolic links pointing inside the project, checks standard system Node.js folders if needed, restores your original `PATH`, and exits cleanly with `{}` if no trusted external `node` program is found.
  - **`SessionStart` (`--session-start`):** Adds a short (`< 2.2 KB`) routing guide telling the main session when to handle small tasks directly (`< 60,000` main-session tokens, `<= 5` turns, and `< 45,000` tokens of file or command output using parallel `Read` calls with `limit <= 600` lines), when to delegate larger multi-file work to `token-governor:lean-worker` or `token-governor:lean-auditor` (`<= 2` heavy helpers at once returning `<= 650`-token `file:line` summaries without re-reading every file in the main session), and how to redirect command output over `8 KB` to a temporary log file.
  - **`PreToolUse` on `Read` (`--pre-read`):**
    - **Keeps permission prompts intact:** Never outputs `"permissionDecision": "allow"`. Allowed reads return `{}` with exit code `0`, so Claude Code's built-in `allow`, `ask`, and `deny` permission rules always apply.
    - **Reads large text files in line ranges (with adaptive context tightening):** Checks whether `agent_id` is present on the hook input to tell the main session (`32,000` bytes / `600` lines below `80,000` context tokens, tightening adaptively to `16,000` bytes / `300` lines at `>= 80,000` tokens and `8,000` bytes / `150` lines at `>= 115,000` tokens) apart from helper subagents (which stay at `36,000` bytes / `800` lines max `limit`), while allowing safe small-tail reads (`offset > 1`, `limit` omitted, no `pages`, and remaining tail `<= max` lines and `<=` the active tail cap of `16,000` bytes, or `8,000` bytes at `>= 115,000` tokens, within an exact `<= 32 MB` scan). Images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.ico`), PDFs (`.pdf`), archives (`.zip`, `.gz`, `.tar`, `.7z`), fonts (`.woff`, `.woff2`, `.ttf`, `.otf`, `.eot`), audio and video (`.mp3`, `.mp4`, `.wav`, `.ogg`, `.flac`, `.webm`, `.mov`), compiled binaries and WebAssembly (`.exe`, `.dll`, `.so`, `.dylib`, `.wasm`), and any file with a zero byte (`0x00`) in its first `8 KB` open without a line limit, while `.svg` files still require `offset` and `limit` when over the byte limit because `.svg` is XML text.
    - **Skips repeat reads of unchanged files (`<= 5 MB`):** Calculates a SHA-256 hash (a fixed-length code calculated from every byte in a file that changes if even one character changes) and combines it with the real file path, `offset`, `limit`, and PDF `pages` (treating `offset: 0`, `offset: 1`, and omitted `offset` all as line `1`, and rejecting negative `offset` values). Saves an `"entries"` map (capped at `512` entries and kept under `96 KB`) outside your repository in `<transcriptDir>/.token-governor-state/.token-governor-<sessionKey>.json` (inside the folder holding Claude Code's session `.jsonl` log file, keyed by session or subagent ID) using a `.lock` file (clearing abandoned locks older than 2.5 seconds) and a temporary-file rename. Blocks unchanged repeat reads and places a 15-second `pending` hold while a read is running.
  - **`PostToolUse` on `Read` (`--post-read`):** Checks the file bytes on disk again before upgrading a `pending` hold to `confirmed`; if the file changed during the read, became unreadable, or returned an error in `tool_response`, the `pending` hold is removed instead of saved. In the main session, always outputs `{}`. Inside helper subagents (`agent_id` present), where `UserPromptSubmit` does not run, reads the subagent's `.jsonl` transcript (a plain-text log file with one JSON record per line), writes the `sub_135k` reminder flag to disk first, and outputs one `135,000`-token wrap-up reminder (`{}` on all other calls).
  - **`PostToolUseFailure` on `Read` (`--post-read-failure`):** Removes the `pending` hold right away when a read fails or is declined so retrying is never blocked. Always outputs `{}`.
  - **`PreCompact` (`--pre-compact`):** Clears the saved `"entries"` map and reminder flags when Claude Code summarizes a long session, and records that compaction just ran so reads made right after compaction are not cleared a second time when the summary marker appears in the transcript.
  - **`UserPromptSubmit` (`--user-prompt`):** Runs for the main session (`{}` for subagents). Reads the end (`256 KB`, expanding to `1 MB` if needed) of `transcript_path`, resets once when a new compaction summary marker appears, adds `input_tokens + cache_creation_input_tokens + cache_read_input_tokens + output_tokens` across multi-part assistant usage records sharing a `message.id` while ignoring subagent transcript rows, clears reminder flags if token use drops below `65,000`, and saves `coord_80k`, `coord_115k`, or `coord_135k` to disk before showing one-time reminders at `80,000` (delegation), `115,000` (pre-firewall tightening warning), and `135,000` (hard orchestrator) tokens.
  - **Fail-open local telemetry (`v: 1`) & live dashboard integration:** Emits optional, fail-open `v: 1` events (`deny_range`, `deny_dup`, `confirm_read`, `firewall_80k`, `firewall_115k`, `firewall_135k`, and `worker_135k`) outside the state lock to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (pure ASCII `< 1 KB` lines, `64 MB` monthly cap, symlink/reparse validation, zero file paths/contents/usernames, `.claude/worktrees/*` normalized back to the parent repository, temp-directory runs suppressed). Disable anytime with `TOKEN_GOVERNOR_TELEMETRY=0` (`false`/`off`) or redirect via `TOKEN_GOVERNOR_TELEMETRY_DIR`. The local live dashboard (`pwsh -NoProfile -File ./dashboard.ps1` or `node ./dashboard/server.js`) indexes Claude Code transcripts under `~/.claude/projects/<project>/<sessionId>.jsonl` plus `subagents/agent-<id>.jsonl` (override with `--claude-root <dir>`), merges projects shared with Antigravity, keeps `claude` step-1 helper baselines isolated from `ide`/`cli`, and uses compact streaming ingest with progressive background backfill in live mode.
- `agents/lean-worker.md`: Helper subagent for editing code and running tests (`model: inherit`, built-in tools `Read, Edit, Write, MultiEdit, Grep, Glob, Bash, PowerShell`, excluding `mcp__*` and `ToolSearch`).
- `agents/lean-auditor.md`: Read-only helper subagent for code, diff, and documentation checks (`model: inherit`, built-in tools `Read, Grep, Glob, Bash, PowerShell`, excluding `mcp__*` and `ToolSearch`).

## Installing or Updating

Inside an open `claude` session:

```text
/plugin marketplace add cptjamestiberiouskirk-pixel/token-governor
/plugin install token-governor@token-governor
```

From a terminal directly from GitHub:

```sh
claude plugin marketplace add cptjamestiberiouskirk-pixel/token-governor
claude plugin install token-governor@token-governor
```

From a local clone of `token-governor` with `--strict` validation:

```sh
claude plugin validate . --strict
claude plugin validate ./plugins/token-governor-claude --strict
claude plugin marketplace add .
claude plugin install token-governor@token-governor
```

With PowerShell 7 (`pwsh`), `install.ps1 -InstallClaude` runs all repository checks (pure ASCII, strict `CRLF` on all `*.ps1` scripts, and all automated test suites; use `-Check -SkipAgy` for headless read-only checks without `agy`) and installs or updates the plugin while preserving your existing Claude Code installation scope (`user`, `project`, or `local`):

```powershell
pwsh -NoProfile -File ./install.ps1 -InstallClaude
```

# Token Governor for Google Antigravity

Token Governor (`v0.3.3`) is a plugin for Google Antigravity (`agy` command-line tool and code editor) that reduces AI input token use on Windows, macOS, and Linux. It uses only built-in Node.js 22+ modules (`fs`, `path`, `os`, `crypto`, and `perf_hooks`; zero external `npm` packages, zero background daemons, and zero network calls), keeps your selected AI model (`Model: "inherit"`), keeps Antigravity's built-in permission prompts and terminal sandbox rules, and runs alongside `trailmark-antigravity`. A companion bundle for Anthropic Claude Code and Claude Desktop's **Code** tab lives in `plugins/token-governor-claude/`, and an optional local live savings dashboard lives at the repository root (`dashboard.ps1` + `dashboard/`).

In a 4-turn multi-file comparison measured in Antigravity, Token Governor reduced total input tokens in the main session by `57.7%` (`858,000` down to `363,000`), reduced the largest single turn by `39.5%` (`121,000` down to `73,000`), and reduced combined input tokens across the main session and helper sessions by `33.0%` (`1,306,000` down to `875,000`). When extra Model Context Protocol (MCP) tool servers were connected in Antigravity, helper step-1 tool-list size dropped from about `25,800` tokens to `13,500`-`14,700` tokens.

## Files Included in This Bundle

- `plugin.json`: Antigravity plugin manifest (`token-governor` `v0.3.3`).
- `hooks.json` and `scripts/token-governor.js`:
  - **Before opening a file (`PreToolUse` on `read_file` and `view_file`, `--pre-read`):**
    - **Keeps permission prompts intact:** Returns `"allow"` only for regular single-link files inside your open project folders (`workspacePaths`) when no parent folder is a symbolic link or Windows folder junction. Returns `"ask"` for files outside your project, missing files, multi-link files, or linked paths so Antigravity shows its normal approval prompt. Terminal commands (`run_command`) are not hooked.
    - **Reads large text files in line ranges (with adaptive context tightening):** Text files over `32,000` bytes in your main session (which Antigravity calls the *Coordinator*) must pass `StartLine` and `EndLine` covering at most `600` lines, tightening adaptively to `16,000` bytes / `300` lines at `>= 80,000` main-session context tokens and `8,000` bytes / `150` lines at `>= 115,000` tokens. Safe small-tail reads (`StartLine > 1`, `EndLine` omitted, valid `ByteOffset`, and remaining tail `<= max` lines and `<=` the active tail cap of `16,000` bytes, or `8,000` bytes at `>= 115,000` tokens, within an exact `<= 32 MB` scan) are still allowed. Helper sessions (subagents) stay at `36,000` bytes and `800` lines per read. Images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`), PDFs (`.pdf`), audio and video (`.mp3`, `.wav`, `.ogg`, `.flac`, `.mp4`, `.webm`, `.mov`), archives (`.zip`, `.gz`, `.7z`), fonts (`.woff`, `.woff2`, `.ttf`, `.otf`), executables (`.exe`, `.dll`), and any file with a zero byte (`0x00`) in its first `8 KB` (such as `.wasm`) open normally; `.svg` files are plain XML text and still require line ranges when over the byte limit.
    - **Skips repeat reads of unchanged files:** For regular files up to `5 MB`, calculates a SHA-256 hash (a fixed-length code calculated from every byte in a file that changes if even one character changes) and combines it with the real file path, `StartLine`, `EndLine`, and `ByteOffset`. Saves a `"reads"` list (up to `512` entries, kept under `64 KB`) outside your repository in `<artifactDir>/scratch/.token-governor-<conversationId>.json` (inside Antigravity's per-session data folder for that conversation ID). If the exact same unchanged range was already confirmed in this session, or is already running within a 15-second `pending` hold, blocks the duplicate read and points to the earlier turn.
  - **After opening a file (`PostToolUse` on `read_file` and `view_file`, `--post-read`):**
    - Always outputs `{}` and never changes the file text returned to the agent.
    - Marks the matching `callId` `pending` hold as `confirmed` when the read finishes without an error (or re-hashes the file on disk when `callId` is absent), clears older hashes for that file if it was recently edited, or deletes the `pending` hold right away if the read failed or was declined so retrying is never blocked.
  - **Before each model step (`PreInvocation`, `--pre-invocation`):**
    - Reads the end of `transcript_full.jsonl` (the session log file storing one JSON record per line) and adds `input_tokens + cache_read_tokens + output_tokens` from the latest model reply plus up to `25,000` estimated tokens per new message after that reply. Writes the reminder flag (`coord_80k`, `coord_115k`, `coord_135k`, or `worker_135k`) to `<artifactDir>/scratch/.token-governor-<conversationId>.json` before returning any message so reminders never repeat on later steps: adds a delegation notice at `80,000` tokens, a zero-model-token `user_markdown` pre-firewall warning at `115,000` tokens (`firewall_115k`), and a hard orchestrator notice at `135,000` tokens in the main session (or `135,000` tokens in a helper session).
    - Resets the saved read list and reminder flags once after Antigravity summarizes a long chat (`# Resuming from a compaction`), and resets reminder flags if token use drops below `65,000`.
  - **Fail-open local telemetry (opt-out):**
    - Appends `< 1 KB` pure-ASCII JSONL events (`deny_dup`, `deny_range`, `confirm_read`, and reminder milestones) outside the session state lock to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (64 MB per-file cap, `O_NOFOLLOW` + full reparse-point chain validation, no filenames/contents/usernames, auto-skipped for `os.tmpdir()` test payloads).
    - Disable anytime with `TOKEN_GOVERNOR_TELEMETRY=0` (`false`/`off`), or override the folder with `TOKEN_GOVERNOR_TELEMETRY_DIR`.
    - Pair with the optional local dashboard at the repository root (`pwsh -NoProfile -File ./dashboard.ps1`, bound strictly to `127.0.0.1`, zero MCP schema overhead, 4 metric modes, Astral Teal / Obsidian Razor themes, and Streamer Mode).
- `agents/lean-worker.md`: Helper subagent for editing files, running scripts, and verifying tests (`Model: "inherit"`), loading only 6 built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `send_message`) without extra connected MCP server tool descriptions.
- `agents/lean-auditor.md`: Read-only helper subagent for searching code, reviewing diffs, and checking docs (`Model: "inherit"`), loading only 3 built-in tools (`read_file`, `run_command`, `send_message`) without extra connected MCP server tool descriptions.
- `rules/AGENTS.md`: Short (`< 3 KB`) routing instructions telling the main session when to run quick tasks directly (`< 60,000` main-session tokens, `<= 5` turns, and `< 45,000` tokens of file or command output), when to start `lean-worker` or `lean-auditor` (`<= 2` heavy helpers at once returning `<= 650`-token `file:line` summaries without re-reading every file in the main session), and which commands on Windows require host terminal access.

## Installing or Updating From the Repository

From the root of a local `token-governor` clone, validate and install `plugins/token-governor/` into `~/.gemini/config/plugins/token-governor/` on Windows, macOS, or Linux:

```sh
agy plugin validate ./plugins/token-governor --strict
agy plugin install ./plugins/token-governor
```

With PowerShell 7 (`pwsh`), `install.ps1 -Install` checks pure ASCII characters, strict `CRLF` line endings on all repo `*.ps1` scripts (`install.ps1` and `dashboard.ps1`), all automated test suites (Antigravity, Claude Code, and local dashboard), and `agy plugin validate --strict --json`, then installs or updates the files in place even while Antigravity is open on Windows (pass `-Check -SkipAgy` for headless read-only verification without `agy`):

```powershell
pwsh -NoProfile -File ./install.ps1 -Install
```

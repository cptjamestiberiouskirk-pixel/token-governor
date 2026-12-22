<div align="center">

<img src="docs/icon-animated.svg" alt="Token Governor icon" width="96" height="96">

# Token Governor

**A plugin for Google Antigravity (`agy`) and Anthropic Claude Code (`claude`, code editor / IDE extensions, and the Claude Desktop "Code" tab) that reduces AI input token use on Windows, macOS, and Linux. It requires the AI agent to read large text files in line ranges, skips repeat reads of unchanged files using SHA-256 hashes, shows one-time reminders when a session grows large, and includes two helper agents that load only built-in tools, while keeping your chosen AI model and all normal permission prompts.**

[![Tests](https://github.com/cptjamestiberiouskirk-pixel/token-governor/actions/workflows/tests.yml/badge.svg)](https://github.com/cptjamestiberiouskirk-pixel/token-governor/actions/workflows/tests.yml)
[![Release v0.3.3](docs/badges/release-v0.3.3.svg)](https://github.com/cptjamestiberiouskirk-pixel/token-governor/releases)
[![License: MIT](docs/badges/license-mit.svg)](LICENSE)
[![Node.js >=22](docs/badges/node-22.svg)](#what-you-need-before-you-start)
[![Antigravity Plugin](docs/badges/agent-antigravity.svg)](plugins/token-governor/README.md)
[![Claude Code Plugin](docs/badges/agent-claude-code.svg)](plugins/token-governor-claude/README.md)
[![PowerShell 7 Installer](docs/badges/pwsh-7.svg)](#install)

[What problem this solves](#what-problem-this-solves) | [Words used](#words-used-in-this-readme) | [What changes](#what-changes-when-token-governor-is-installed) | [What happens in a session](#what-happens-in-a-session) | [Live dashboard](#live-real-time-dashboard) | [Host differences](#host-differences) | [Before you start](#what-you-need-before-you-start) | [Install](#install) | [Updating](#updating) | [Security](#security) | [Repository layout](#repository-layout) | [Testing](#working-on-this-repository) | [Troubleshooting](#troubleshooting) | [License](#license)

</div>

<div align="center">
  <img src="docs/hero-demo.svg" alt="Animated terminal walkthrough of Token Governor 0.3.3 in Antigravity and Claude Code: blocking an unbounded read of a 68 KB text file, allowing a 600-line range and saving its SHA-256 hash, skipping a repeat read of those unchanged lines, showing a one-time reminder past 80,000 tokens, and running install.ps1 -Check" width="880">
  <p><em>Reading a large text file in 600-line ranges, skipping a repeat read of unchanged lines, showing a one-time reminder past 80,000 tokens, and running the verification script.</em></p>
</div>

## What problem this solves

When you use an AI coding agent such as Google Antigravity or Anthropic Claude Code, you type a request in plain English (for example, "fix the failing login test"), and the agent opens files in your project, edits code, and runs terminal commands to check its work.

AI models do not remember earlier steps on their own. Text is broken into small pieces of words called **tokens** (roughly 4 English characters per token). Every time the agent takes another step in a conversation, the app has to re-send **everything in the conversation so far**: your prompts, tool instructions, command output, and every file the agent has opened. If the agent opens an entire 1,800-line file on step 2 when it only needed 40 lines, the extra 1,760 lines are re-sent and counted again on step 3, step 4, step 5, and every later step.

In long sessions, four common agent habits waste large numbers of input tokens:

1. **Opening whole large files:** Reading an entire source file or log file when only one function or section is needed.
2. **Reading the same unchanged file twice:** Opening the exact same lines again several turns later, adding a second copy of identical text to the conversation.
3. **Re-reading files after a helper finishes:** Starting a separate helper session to edit or inspect several files, then opening all of those same files again in the main session.
4. **Loading unused tool lists into helper sessions:** Starting helper sessions that load long tool descriptions for every extra connected server (such as browser, 3D, or database add-ons) when the helper only needs basic file and command tools.

Written prompt rules alone ("please only read the lines you need") stop being followed consistently as a conversation gets longer. Token Governor backs up short routing instructions with automatic event scripts (called **hooks**) and two built-in-only helper agents (`lean-worker` and `lean-auditor`) for **both** Google Antigravity (`plugins/token-governor/`) and **Anthropic Claude Code + Claude Desktop's "Code" tab** (`plugins/token-governor-claude/` and `.claude-plugin/marketplace.json`). Both hook bundles run in under `120` milliseconds per hook call using built-in Node.js modules only, with zero external `npm` packages, zero background daemons, and zero network calls. Both bundles keep your selected AI model, keep every built-in permission prompt, and work alongside `trailmark`. Version `0.3.3` also adds fail-open local telemetry (opt-out anytime via `TOKEN_GOVERNOR_TELEMETRY=0`) and an optional local live savings dashboard (`pwsh -NoProfile -File ./dashboard.ps1`) bound strictly to `127.0.0.1` with zero MCP tool-schema overhead.

## Words used in this README

| Word | What it means here |
|---|---|
| **Repo** | Short for *repository*: a project folder tracked by Git that holds source code, tests, and documentation. |
| **Agent** | An AI coding assistant that reads files, edits code, and runs commands to finish a task you describe. |
| **Host** | The app that runs the agent and its plugins. Token Governor supports two hosts: **Google Antigravity** and **Anthropic Claude Code** (including code editor / IDE extensions and Claude Desktop's **Code** tab). |
| **CLI** | Short for *command-line interface*: a text command tool you run in a terminal, such as `agy`, `claude`, `git`, or `node`. |
| **IDE** | Short for *integrated development environment*: a code editor app such as VS Code, Cursor, JetBrains editors, or Google Antigravity. |
| **Session** | One conversation thread with the agent from start to finish. |
| **Turn** | One request-and-reply cycle in a session. A single turn can include several file reads or command runs before the agent replies. |
| **Main session** | The primary conversation where you type your requests. Antigravity calls this the *Coordinator*. |
| **Helper session** | A separate, temporary agent conversation started by the main session to complete one subtask and return a short summary. Antigravity and Claude Code call this a *subagent*. Token Governor adds two helper agents: `lean-worker` (for edits and tests) and `lean-auditor` (for read-only checks). |
| **Token** | A small unit of text (roughly 4 characters, or about three-quarters of an English word) that AI models use to measure and bill input and output. |
| **Context window** | The maximum number of tokens an AI model can hold in one session at one time, including all earlier messages, tool results, and file reads. |
| **Compaction** | When the host summarizes older messages in a long session into a shorter note so the conversation fits inside the context window again. |
| **Hook** | A small script that the host runs automatically right before or right after a specific event, such as opening a file or sending a prompt. A hook can allow an action, block it with instructions on what to do instead, or add a one-time note. |
| **Plugin** | A folder containing hooks, helper agent definitions, and instructions that adds features to Antigravity or Claude Code. |
| **Marketplace** | A catalog file (`.claude-plugin/marketplace.json`) that tells Claude Code where to find and install a plugin from GitHub or a local folder. |
| **MCP server** | An optional add-on program using the *Model Context Protocol* that gives an agent extra tools (such as browser automation, documentation search, or database queries). Each connected server adds its tool descriptions to the start of a session unless excluded. |
| **SHA-256 hash** | A fixed-length 64-character code calculated from every byte in a file that changes if even one character in the file changes. |
| **Shortcut link** | A file or folder entry that points to another path on disk: called a *symbolic link* on macOS, Linux, and Windows, or a *folder junction* on Windows. |
| **Node.js** | The free JavaScript runtime used on Windows, macOS, and Linux to run Token Governor's hook scripts and automated tests. |
| **PowerShell 7** | The modern cross-platform command shell started with `pwsh`. Both `install.ps1` and `dashboard.ps1` run in PowerShell 7 (`pwsh`), never the older Windows PowerShell 5.1 (`powershell.exe`). |
| **Git Bash** | The Bash command shell installed with Git for Windows. Claude Code uses Git Bash on Windows to run plugin hook scripts. |
| **Terminal** | A text command window where you run commands such as `git`, `node`, `agy`, `claude`, or `pwsh`. |
| **`.jsonl` file** | A plain-text log file (*JSON Lines*) that stores one JSON record per line. Antigravity and Claude Code save session transcripts as `.jsonl` files, and local telemetry stores monthly events as `.jsonl`. |
| **Telemetry (local)** | Optional fail-open event records written locally to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (without filenames, file contents, or usernames; disable anytime with `TOKEN_GOVERNOR_TELEMETRY=0`). |
| **SSE** | Short for *Server-Sent Events*: one-way live updates pushed from the local `127.0.0.1` dashboard server to your browser tab as sessions progress. |
| **`CRLF` and `LF`** | How a text file marks the end of each line: PowerShell scripts (`*.ps1`, including `install.ps1` and `dashboard.ps1`) use two characters (`CRLF`, carriage return + line feed), while Unix, macOS, and Git Bash scripts (`*.sh`, including `run-hook.sh`) use one character (`LF`, line feed). |

## What changes when Token Governor is installed

| Situation | Without Token Governor | With Token Governor |
|---|---|---|
| **Opening a large text file** | A single file-read call can pull hundreds or thousands of lines into the session when the agent only needed one function. | Text files over `32,000` bytes in the main session must request a line range of at most `600` lines (tightening adaptively in the main session to `16,000` bytes / `300` lines at `80,000` tokens and `8,000` bytes / `150` lines at `115,000` tokens; `36,000` bytes and `800` lines in helper sessions), except safe small-tail reads starting after line `1` with no end bound when the remaining tail is at most `16,000` bytes (`8,000` bytes at `115,000+` tokens) and within the active line limit. |
| **Reading the same unchanged file twice** | The agent can open the exact same lines again a few turns later, adding a second copy of identical text to the session. | Calculates a SHA-256 hash of regular files up to `5 MB`; if the file and requested line range have not changed on disk, blocks the repeat read and points to the earlier read. |
| **Editing a file and reading it again** | Simple caches can serve stale text or block valid re-reads after an edit. | Changing even one character changes the file's SHA-256 hash, clears older saved hashes for that file, and allows reading the updated file right away. |
| **Files outside your project or behind shortcut links** | A hook that blindly returned `"allow"` on every path would skip built-in approval prompts. | Never skips built-in permission prompts: Antigravity gets `"allow"` only on plain single-link files inside your open project with no shortcut links, and `"ask"` everywhere else; Claude Code hooks never output `"permissionDecision": "allow"`, so Claude Code's built-in `allow`, `ask`, and `deny` rules always decide. |
| **Starting a helper session when MCP servers are connected** | Default helper sessions load tool descriptions for every connected MCP server (measured at about `25,800` tokens on step 1 in Antigravity with extra servers connected). | `lean-worker` and `lean-auditor` load only built-in file, search, and terminal tools while keeping your selected AI model (measured in Antigravity at `13,500`-`14,700` tokens on step 1). |
| **After a helper session finishes** | The main session often opens every file the helper just edited or checked, doubling main-session token growth. | Each helper returns a `<= 650`-token summary with exact `file:line` references, and the main session uses those references without re-reading every file. In a 4-turn comparison measured in Antigravity, total main-session input tokens dropped by `57.7%` (`858,000` down to `363,000`), the largest single turn was `39.5%` smaller (`121,000` down to `73,000`), and combined main-plus-helper input tokens dropped by `33.0%` (`1,306,000` down to `875,000`). |
| **When a long session grows large** | Token counts climb past `80,000`, `115,000`, and `135,000` tokens with no automatic check. | Shows one reminder at `80,000` tokens, one pre-firewall warning at `115,000` tokens (`metadata.user_markdown` in Antigravity; `UserPromptSubmit` in Claude Code; `firewall_115k` telemetry), and one orchestrator reminder at `135,000` tokens (each saved to disk before display so it never repeats), tightens main-session reads at `80,000` (`16,000` bytes / `300` lines) and `115,000` (`8,000` bytes / `150` lines), and resets automatically after chat compaction or when token use drops below `65,000`. |

## What happens in a session

<div align="center">
  <img src="docs/architecture-flow.svg" alt="Step-by-step diagram of Token Governor in Antigravity and Claude Code: checking current session token count and compaction status, deciding whether to stay in the main session or start lean-worker or lean-auditor, checking line-range limits and SHA-256 hashes before each file read, confirming or removing the pending hold after the read finishes, and returning a short file:line summary from helpers" width="880">
  <p><em>How routing instructions, file-read hooks, session token reminders, and helper summaries work together during a turn.</em></p>
</div>

During a coding session in Antigravity or Claude Code, Token Governor runs at four points:

1. **Choosing direct work vs a helper session:** At the start of a session (`rules/AGENTS.md` in Antigravity; `SessionStart` in Claude Code), short instructions tell the main session to handle small jobs directly and delegate multi-file jobs to `lean-worker` or `lean-auditor`.
2. **Checking session token size:** Before a new model turn (`PreInvocation` in Antigravity; `UserPromptSubmit` in the main session and `PostToolUse` inside helpers in Claude Code), the script reads the end of the session transcript `.jsonl` file and shows a one-time reminder if the session has crossed `80,000`, `115,000` (pre-firewall warning via `metadata.user_markdown` in Antigravity or `UserPromptSubmit` in Claude Code), or `135,000` tokens.
3. **Checking each file read before and after it runs:** Before a file opens (`PreToolUse`), the script enforces line-range limits on large text files (`32,000` bytes / `600` lines in the main session, tightening adaptively to `16,000` bytes / `300` lines at `80,000` tokens and `8,000` bytes / `150` lines at `115,000` tokens; `36,000` bytes / `800` lines in helpers) and checks the file's SHA-256 hash to skip unchanged repeat reads. After the read (`PostToolUse`, plus `PostToolUseFailure` in Claude Code), it confirms the read record or removes the temporary hold if the read failed (in Claude Code, and in Antigravity when no call ID is present, `PostToolUse` also re-checks the file bytes on disk before confirming).
4. **Returning a short `file:line` report from helpers:** When `lean-worker` or `lean-auditor` finishes, it returns one `<= 650`-token summary citing exact `file:line` numbers so the main session does not need to open those files again.

### 1. Reading large files in line ranges

<div align="center">
  <img src="docs/screen-1-large-file-reads.svg" alt="Reading large files in line ranges in Antigravity and Claude Code: 32,000-byte and 600-line limit in the main session versus 36,000-byte and 800-line limit in helper sessions, binary and image files opening normally while SVG text files use line ranges, and built-in permission prompts staying intact" width="880">
  <p><em>Small text files and media files open normally; large text files must request a line range, and outside files still ask for your approval.</em></p>
</div>

- **Separate limits for the main session and helper sessions:**
  - **Main session (`32,000` bytes / `600` lines, with adaptive context tightening):** Text files up to `32,000` bytes open in one call, and larger text files must request a range of at most `600` lines (`StartLine` and `EndLine` on `read_file` or `view_file` in Antigravity; `offset` and `limit` on `Read` in Claude Code, where `offset: 0`, `offset: 1`, and omitted `offset` all start at line `1`, and negative `offset` values are rejected). When main-session context reaches `80,000` tokens, limits tighten adaptively to `16,000` bytes / `300` lines; at `115,000` tokens, they tighten to `8,000` bytes / `150` lines. Safe small-tail reads starting after line `1` with no end bound (`EndLine` / `limit` omitted) remain allowed when the remaining tail to EOF is within the active line limit and `<= 16,000` bytes (`<= 8,000` bytes at `115,000+` tokens, exact within the `32 MB` scan cap).
  - **Helper sessions (`36,000` bytes / `800` lines):** Hands-on editing and audit subagents allow text files up to `36,000` bytes in full, or ranges up to `800` lines on larger text files (plus safe small-tail reads starting after line `1` with no end bound when the remaining tail to EOF is `<= 16,000` bytes and `<= 800` lines).
  - **How main vs helper is detected:** Antigravity reads the start of `transcript_full.jsonl` (up to `512 KB` in `64 KB` chunks): a transcript starting with your typed message (`"source": "USER_EXPLICIT"`) is the main session, while one starting directly with an agent step (`"type": "PLANNER_RESPONSE"`) is a helper. Claude Code checks whether `agent_id` is present on the hook JSON input.
- **Images, PDFs, and binary files open without line limits; `.svg` files use line ranges:** Both hosts skip the line-range rule for images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`), PDFs (`.pdf`), audio and video (`.mp3`, `.wav`, `.ogg`, `.flac`, `.mp4`, `.webm`, `.mov`), compressed archives (`.zip`, `.gz`, `.7z`), fonts (`.woff`, `.woff2`, `.ttf`, `.otf`), executables (`.exe`, `.dll`), and any file containing a zero byte (`0x00`) in its first `8 KB` (such as compiled binaries and `.wasm` WebAssembly files); Claude Code also exempts `.tar`, `.eot`, `.wasm`, `.so`, and `.dylib` by file extension. Because `.svg` files are plain XML text that can contain thousands of lines, `.svg` files over the byte limit still require a line range.
- **Permission prompts are never weakened:**
  - In **Antigravity**, returning `{"decision": "allow"}` skips the editor's file-read prompt. Token Governor returns `"allow"` **only** when every parent folder from the drive root down to the file is a real directory (no symbolic links or Windows folder junctions), the file is a regular single-link file (`nlink <= 1`), and its real path sits inside your open project (`workspacePaths`). For any outside path, missing file, shortcut link, multi-link file, or network path, it returns `{"decision": "ask"}` so Antigravity shows its normal prompt. Terminal commands (`run_command`) are not hooked.
  - In **Claude Code**, `token-governor-claude.js` never returns `"permissionDecision": "allow"`. Allowed reads exit `0` with `{}` so Claude Code's own `allow`, `ask`, and `deny` permission rules always run unchanged.

### 2. Skipping repeat reads of unchanged files

<div align="center">
  <img src="docs/screen-2-skipping-repeat-reads.svg" alt="Skipping repeat reads of unchanged files: placing a 15-second pending hold before a read, confirming after a clean read (with a disk byte re-check in Claude Code) or cleaning up on error, skipping unchanged repeat reads by SHA-256 hash, allowing re-reads right after a 1-byte edit, and storing up to 512 entries outside the repo (under 64 KB in Antigravity and under 96 KB in Claude Code)" width="880">
  <p><em>Each read records the file's SHA-256 hash and line range. Unchanged repeat reads are skipped; changing even one character allows re-reading right away.</em></p>
</div>

- **Checking file bytes with a SHA-256 hash:** For regular files up to `5 MB`, Token Governor calculates a **SHA-256 hash** (a fixed-length 64-character code calculated from every byte in the file that changes if even one character changes) and combines it with the file's real path and requested range (`StartLine`, `EndLine`, and `ByteOffset` in Antigravity; `offset`, `limit`, and PDF `pages` in Claude Code).
- **15-second pending hold, mid-read change check, and error/cancel cleanup:**
  1. **Before the read (`PreToolUse --pre-read`):** If the exact same path, range, and SHA-256 hash is already `confirmed` in the current session, or is already running within a 15-second `pending` hold from a parallel read call, the hook blocks the duplicate read and tells the agent which earlier step already read those lines. Otherwise, it writes a 15-second `pending` hold.
  2. **After the read (`PostToolUse --post-read`, plus `PostToolUseFailure --post-read-failure` in Claude Code):** When the read finishes without an error, Antigravity promotes the matching `callId` hold directly from `pending` to `confirmed` (re-hashing the file on disk only when `callId` is absent), while Claude Code always re-checks the file bytes on disk before upgrading `pending` to `confirmed` (discarding the `pending` hold if the file changed while the read was running or became unreadable). Confirming a read removes any older hashes saved for earlier versions of that file. If the read failed or you declined a permission prompt, the `pending` hold is deleted right away so retrying is never blocked.
- **Immediate re-reads after edits (including undo):** Editing even 1 byte on disk produces a new SHA-256 hash, so the next read is allowed immediately. Because confirming the new hash deletes older hashes for that file path, undoing an edit (changing a file from `A` to `B` and back to `A`) also allows reading `A` again.
- **Crash-safe temporary file outside your repository:** Session read records are capped at `512` entries (kept under `64 KB` in Antigravity as a `"reads"` list, and under `96 KB` in Claude Code as an `"entries"` map) and stored outside your Git workspace: `<artifactDir>/scratch/.token-governor-<conversationId>.json` in Antigravity (where `<artifactDir>` is Antigravity's per-session data folder and `<conversationId>` is the session ID) and `<transcriptDir>/.token-governor-state/.token-governor-<sessionKey>.json` in Claude Code (where `<transcriptDir>` is the folder holding Claude Code's session `.jsonl` log file and `<sessionKey>` is the session or helper subagent ID). Writes use a `.lock` file (automatically clearing abandoned locks older than `2.5` seconds) and write to a temporary file before renaming into place so parallel reads never corrupt the JSON file.

### 3. One-time reminders as a session grows

<div align="center">
  <img src="docs/screen-3-chat-size-warnings.svg" alt="One-time session size reminders: no message under 60,000 tokens, one-time reminders at 80,000 and 135,000 main-session tokens and 135,000 helper tokens, saving the reminder flag to disk before displaying the message, and resetting after chat compaction" width="880">
  <p><em>The hook checks how many tokens the session has used, writes the milestone flag to disk first, and shows one reminder when crossing 80,000 or 135,000 tokens.</em></p>
</div>

- **Measuring current session tokens:**
  - In **Antigravity**, `PreInvocation` (`--pre-invocation`) reads the end of `transcript_full.jsonl` (`256 KB`, expanding to `1 MB` if needed, capped at `750` milliseconds) and adds `input_tokens + cache_read_tokens + output_tokens` from the latest model reply, plus up to `25,000` estimated tokens (1 token per 4 characters) for each new message added after that reply.
  - In **Claude Code**, `UserPromptSubmit` (`--user-prompt`) reads the end of `transcript_path` (`256 KB`, expanding to `1 MB` if needed) for the main session, adding `input_tokens + cache_creation_input_tokens + cache_read_input_tokens + output_tokens` across multi-part assistant usage rows that share a `message.id` while ignoring helper subagent rows. Inside helper subagents (where `UserPromptSubmit` does not fire), `PostToolUse` on `Read` checks the subagent's own transcript with the same token sum for the `135,000`-token milestone.
- **Four session-size milestones:**
  - **Under `60,000` tokens:** No reminder is added.
  - **`80,000` tokens (main session):** Adds one reminder that direct reads are tightened to `16,000` bytes / `300` lines (`<= 300` lines) and to send multi-file work to `lean-worker` or `lean-auditor` (further tightening to `8,000` bytes / `150` lines at `115,000` tokens).
  - **`115,000` tokens (main session, pre-firewall):** Adds one pre-firewall notice (`metadata.user_markdown` in Antigravity with zero model-context bloat; `UserPromptSubmit` in Claude Code) recommending `/compact` or a fresh session, tightens main-session read limits to `8,000` bytes / `150` lines (and the small-tail cap to `8,000` bytes), and records a `firewall_115k` telemetry event.
  - **`135,000` tokens (main session and helper sessions):** In the main session, adds one firmer reminder to delegate remaining multi-file edits, searches, and reviews to fresh helpers (running at most `2` heavy helpers at the same time to stay below per-minute API rate limits). In a helper session, adds one reminder to wrap up the current check without opening more large files and return a `<= 650`-token `file:line` summary so a fresh helper can take the next step if needed.
- **Saved to disk before display:** The hook writes the milestone flag (`coord_80k`, `coord_115k`, or `coord_135k` in the main session; `worker_135k` in Antigravity helpers or `sub_135k` in Claude Code helpers) to the session's temporary `.json` file *before* returning any reminder text. If the state folder is missing or read-only and the write fails, the hook returns `{}` rather than risking the same reminder repeating on every turn.
- **Automatic reset on compaction:** When a long session is summarized (`# Resuming from a compaction` in Antigravity; the `PreCompact` hook and compaction summary entries in Claude Code), Token Governor clears the saved read list and reminder flags once so files whose earlier text was summarized away can be read again when needed. Reminder flags also clear if session token use drops below `65,000`.

### 4. Helper sessions without extra MCP tool lists

<div align="center">
  <img src="docs/screen-4-small-helper-agents.svg" alt="Helper sessions and measured savings: staying in the main session for small tasks under 60,000 tokens versus delegating larger tasks to lean-worker and lean-auditor without extra MCP tool lists, 57.7 percent lower main-session input tokens measured in a 4-turn Antigravity comparison, and in-place Windows updates via install.ps1" width="880">
  <p><em>Small tasks stay in the main session; larger multi-file jobs run in helper sessions that load only built-in tools and return concise file:line summaries.</em></p>
</div>

- **When to stay in the main session vs start a helper:** Starting a helper session creates a new conversation that loads its own system prompt and tool definitions (`~13,500`-`14,700` tokens on step 1 as measured in Antigravity). Token Governor's routing instructions (`rules/AGENTS.md` in Antigravity; `SessionStart` in Claude Code) give the main session a clear rule:
  - **Stay in the main session** when the main session is under `60,000` tokens, the job takes `5` turns or fewer, and total file or command output is under `45,000` tokens (`~160 KB`). Read `<= 600`-line ranges in parallel and redirect command output over `8 KB` to a temporary log file.
  - **Start `lean-worker` or `lean-auditor`** when the main session is at `60,000+` tokens, the job reads `45,000+` tokens (`~160 KB`) of file or tool output, or the workflow spans `6+` turns (such as multi-file `edit + test + review`).
- **Built-in tools only, keeping your selected AI model:** When extra MCP servers are connected to your host, default subagents receive every connected server's tool definitions on step 1. Both `lean-worker` (for edits, scripts, and tests) and `lean-auditor` (for read-only code, diff, and doc audits) inherit your active AI model (`Model: "inherit"` in Antigravity; `model: inherit` in Claude Code) and load only built-in file, search, and terminal tools (in Claude Code, explicitly blocking `mcp__*` and `ToolSearch`).
- **Measured token reductions in Antigravity:** Each helper returns one `<= 650`-token summary citing tool-verified `file:line` ranges, and the main session uses those citations directly instead of opening every edited or audited file a second time (allowing at most 1 bounded spot-check if an ambiguity exists). In a 4-turn multi-file comparison measured in Antigravity:
  - Main-session cumulative input tokens dropped by **`57.7%`** (`858,000` down to `363,000`).
  - The largest single turn dropped by **`39.5%`** (`121,000` down to `73,000`).
  - Combined input tokens across the main session and all helper sessions dropped by **`33.0%`** (`1,306,000` down to `875,000`).
  - With extra MCP servers connected in Antigravity, helper step-1 tool-list size dropped from about **`25,800` tokens** on a default subagent to **`13,500`-`14,700` tokens** on `lean-auditor` and `lean-worker`.

## Live real-time dashboard

Token Governor `v0.3.3` includes an optional, zero-dependency local web dashboard (`dashboard/` + `dashboard.ps1`) that indexes both Google Antigravity (`~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/brain`) and Anthropic Claude Code (`~/.claude/projects/<project>/<sessionId>.jsonl` plus `subagents/agent-<id>.jsonl`) session transcripts alongside local telemetry to show live token savings in your browser. Workspaces shared across both hosts are merged into one project view (normalizing Claude Code `.claude/worktrees/*` paths back to their parent repository), while `claude`, `ide`, and `cli` step-1 helper baselines stay isolated. It is not an MCP server (so it adds **zero MCP tool-schema overhead** to your chats), installs zero `npm` packages, makes zero outbound network calls, and binds strictly to loopback `127.0.0.1`.

### Starting the dashboard

Run `dashboard.ps1` in PowerShell 7 (`pwsh`) from the repository root:

```powershell
# Start the local dashboard on http://127.0.0.1:47821/ (falls back to a free local port if 47821 is busy)
pwsh -NoProfile -File ./dashboard.ps1

# Choose an explicit custom port or start without opening a browser tab automatically
pwsh -NoProfile -File ./dashboard.ps1 -Port 47900 -NoOpen

# Print a single JSON metrics snapshot to stdout and exit immediately
pwsh -NoProfile -File ./dashboard.ps1 -Once

# Run read-only dashboard verification (ASCII, strict CRLF on dashboard.ps1, JS syntax, path hygiene)
pwsh -NoProfile -File ./dashboard.ps1 -Check

# Log an Antigravity quota snapshot (runs agy usage --json)
pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota

# Log a manual Claude weekly quota snapshot (optional -Claude5h, comma-separated -ClaudeBucket, reset timestamps)
pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota -Claude7d 62 -Claude7dFable 21
pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota -Claude7d 62 -ClaudeBucket "opus=14,sonnet=20" -ClaudeResetAt 2026-12-26T22:00:00Z
```

On macOS or Linux without `pwsh` (or when pointing at custom transcript folders on any OS), you can start the same server directly with `node ./dashboard/server.js` (tries port `47821` and automatically falls back to an available local port if `47821` is unavailable; pass `--port 47900` without `--port-fallback` to require an exact port, `--brain-root <dir>` and/or `--claude-root <dir>` to override Antigravity or Claude Code transcript roots, `--telemetry-dir <dir>` for a custom telemetry folder, or `--once` for a single JSON snapshot on `stdout` with indexing progress printed to `stderr` on runs lasting `>= 1000` ms). In live server mode, Claude Code transcripts use compact streaming ingest and progressive background backfill so active sessions appear immediately while older archives drain asynchronously.

### Metric modes and controls

- **Four metric modes:** Switch live between **Cost-Weighted Tokens** (Mode 1: weights uncached input at `1.0x`, cached replay at `0.10x` or `0.25x`, output at `1x` / `3x` / `5x`, cache writes at `1x` / `1.25x`, and retry output at `3.0x`; Mode 1 output and cache-write weight controls hide automatically in Modes 2-4), **Uncached Input Tokens** (Mode 2: new uncached tokens avoided), **Total Context Replay** (Mode 3: full uncached plus cached tokens across turns), and **Peak Context Headroom** (Mode 4: peak per-turn context tokens saved below the `135,000`-token ceiling, with reconciled bucket and summary peak-saved deltas across distinct and shared buckets).
- **Host filter (`All`, `Antigravity`, `Claude Code`) and three attribution tiers:** Filter all KPIs, charts, and scoped `liveContext` / governed `P50`/`P90` metadata across both hosts or isolate a single host. Switch across **`Causal Enforced Only`** (duplicate-read blocks `1a`, post-denial slicing `1b`, and lean subagent header shedding `1d` minus retry/over-delegation penalties, excluding voluntary bounded reads), **`Direct (Enforced + Guided)`** (the default tier; adds rule-guided bounded range reads while keeping zero benchmark estimates), and **`Verified + Calibrated Routing`** (adds Tier-2 calibrated routing only when physical local A/B benchmark summaries exist on disk in `scratch/ab-results/*/ab-summary.json`, remaining `0` when absent). The calibration rate is `(baseline - governed) / baseline`, pooled by tokens across every summary: each summary gives `baselineTokens`/`governedTokens` when present, otherwise `tgOff.combinedTotal.cumCtx`/`tgOn.combinedTotal.cumCtx` (cumulative input context, coordinator plus subagents) as written by `scratch/run-ab-benchmark.ps1`. A pooled rate at or below `0` (TG=ON used as much context or more) leaves Tier 2 at `0` tokens. When the measured pooled rate is negative, the `Calibrated routing (local A/B)` row in **Mechanism Attribution** says that the clamp set it to `0` and shows the raw rate, the number of summaries and the pooled TG=OFF/TG=ON tokens (with Tier 2 selected, Modes 1-3). `/api/snapshot` returns the same inputs in `meta.tier2Calibration` (`source`, `summaryCount`, `baselineTokens`, `governedTokens`, `rawRate`, `savingsRate`, `clamped`) and the label in the Tier 2 row's `note`.
- **Strict empirical defaults (`Direct (Enforced + Guided)` + `>= 1 read`):** Defaults the **Cohort** bar (`>= 1 read`, `Governed`, `All`, `Cold <= 5 turns`, `Deep >= 6 turns`) to **`>= 1 read`**, hiding zero-read sessions on startup and using zero published benchmark constants. The headline pill shows filtered/total active coverage (`N active convs / M trees (G governed)`), the Context Firewall pill tracks scoped `liveContext` across the active filters, and the distribution KPI displays a governed `P50` / `P90` note when ungoverned sessions in the active denominator keep overall median/P90 at `0`.
- **Transparent pre-plugin, range-read, and zero-savings project visibility:** Ungoverned pre-plugin sessions (trees with zero hook telemetry, zero `lean-worker`/`lean-auditor` helpers, zero hook denials, and zero `[token-governor]` reminders) remain in the `>= 1 read` and `All` denominators with `0` saved tokens (`0.0%`). Chart 1 keeps zero-savings projects visible by default and provides an opt-in **Hide Zero-Savings Projects** toggle, supports clickable ascending/descending sorting on every column (**Project**, **Live Saved Tokens**, **P50 / P90 Scale**, **P50**, **P90**, and **Savings %**), and automatically disambiguates projects sharing the same folder basename via parent-hinted labels (`projLabel`). In governed sessions, **Mechanism Attribution** separates **`Range slicing (hook-enforced)`** from **`Bounded range reads (rule / voluntary)`**.
- **Gate Health & Friction filtering and grouping:** Filter the **Gate Health & Friction** panel by event type (**All**, **FIREWALL**, **DELEGATE**, **OVER_DELEGATE**, **RETRY_TAX**, **DENY_DUP**) with live counts, or toggle **Group by event** to inspect untruncated per-event totals, affected projects, and aggregate token impacts with expandable recent alerts even when older events exceed the 50-item chronological list cap.
- **Real-time updates, Chart 2 breakdowns, compaction markers, and Global Filters:** The browser receives live updates over local Server-Sent Events on `127.0.0.1` as new turns and hook events are written to disk, and the Chart 2 timeseries canvas (`role="img"`, `tabindex="0"`) supports `ArrowLeft`, `ArrowRight`, `Home`, `End`, and `Escape` to inspect bucket tooltips via keyboard. Chart 2 adds a **`By Project` / `By Type`** color toggle (sharing deterministic per-project swatches with Chart 1 and the project filter), amber dashed compaction markers (`C` / `C<n>` badges, a `Compaction` legend item, and a `Compactions` tooltip row), a per-project hover tooltip breakdown (`Projects in bucket`), and an **Enforced / Guided** split in **Mode 4** `By Type` view. The **Global Filters** scope bar summarizes active filters with removable filter chips, a **`Reset filters`** button, and a non-blocking loading indicator (`Updating...`), while Chart 1 project rows and Chart 2 legend pills support click-to-filter and the Project filter popover displays `(in view / total)` tree counts with **`All projects`** and **`Clear`** actions.
- **Anonymized Session Drill-Down drawer (`/api/sessions`):** Clicking **`Sessions`** on any Chart 1 project row or Gate Health alert/group opens an anonymized drill-down drawer (`Session #1`, `Session #2`, ...) scoped to that project and/or event without exposing raw conversation IDs or OS paths (keeping `.proj-name-cell` clicks isolated to project filtering). Open drawer rows mask project names when **Streamer Mode** is toggled, and closing via **`Close`**, backdrop click, or **`Escape`** restores focus to the trigger button.
- **Token Mix & Turn Churn, Usage by Model & Paired A/B:** **Token Mix & Turn Churn** displays raw input, cache write, cache read, and output shares alongside cache hit rate, turns/prompt, output/prompt, hook-denial retry rate, friction loss, compactions, and `>= 200K`-token turns, plus an explicitly labeled **`Observational cohort split (not causal)`** box comparing governed vs ungoverned averages. **Usage by Model & Paired A/B** shows per-model token volume, API-equivalent USD, and **Saved USD / %** as **`Unpriced`** / `--` by default (copy `dashboard/pricing.example.json` to `dashboard/pricing.local.json` for opt-in local API-equivalent USD estimates), summarizes **Cost-Weighted Quota Share (API-Equiv)** (`Cost-Weighted Savings %`, `Saved API-Equiv USD`, `Actual API-Equiv USD`, and `Priced Coverage %` denominator label), and renders the **Paired A/B Calibration Scorecard** (`Cum Context`, `Fresh Input`, `Cache Write` via `cumCacheCreate`, `Cache Read`, `Output`, `Turns`, `Wall Time`, `Total Reads`, and `Blocked Reads`, plus **Measured Paired A/B Quota Delta** by bucket when `quotaBuckets` exist in `ab-summary.json` from `scratch/run-ab-benchmark.ps1`) with paired `Off -> On` deltas and honest unclamped raw `%` alongside any Tier 2 `0%` clamp.
- **Subscription Plan Quota Calibration (opt-in local snapshots):** Optionally collect local account-wide quota snapshots into `~/.gemini/token-governor-telemetry/quota-snapshots.jsonl` using `dashboard/quota-snapshot.js` (`pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota` for Antigravity `agy usage --json`, or `pwsh -NoProfile -File ./dashboard.ps1 -SnapshotQuota -Claude7d <pct> [-Claude7dFable <pct>] [-Claude5h <pct>] [-ClaudeBucket <name>=<pct>[,<name>=<pct>...]] [-ClaudeResetAt <iso>] [-Claude5hResetAt <iso>]` for manual Claude entries; use comma-separated `-ClaudeBucket "opus=14,sonnet=20"` with `dashboard.ps1`, while `--claude-bucket` is repeatable when calling `node dashboard/quota-snapshot.js` directly; `--claude-reset-at` applies to `claude-7d*` weekly buckets only and `--claude-5h-reset-at` applies to `claude-5h`). For automatic logging in the **Claude Code terminal CLI** (under `claude.ai` subscription auth without `ANTHROPIC_API_KEY` overriding auth), configure `statusLine` in `~/.claude/settings.json` as `node <path-to-repo>/dashboard/quota-snapshot.js --claude-statusline` (5-minute identical-bucket debounce). **Claude Desktop's Code tab ignores `~/.claude/settings.json` `statusLine`**, so Claude Desktop users log snapshots manually with `-SnapshotQuota -Claude7d ...` (or `--stdin-json`). Verified Claude Ultra plans have weekly limits only (no 5-hour session limit), including model-specific weekly sub-limits such as Fable (`claude-7d-fable`), which calibrate strictly against matching model-family turns (`claude-fable-*`) rather than mixing in Opus, Sonnet, or Haiku spend. `dashboard/server.js` reads these local JSONL snapshots directly and makes zero outbound network calls; buckets remain `Uncalibrated` until at least 2 non-reset snapshots span priced activity and carry the explicit caveat that proportional account-wide calibration is an estimate, not counterfactual ground truth.
- **Theme toggle & Streamer Mode:** Switch between the **Astral Teal** and **Obsidian Razor** themes, or turn on **Streamer Mode** to mask distinct and disambiguated projects cleanly (`Project #1..N`) before taking screenshots or sharing your screen (conversation IDs are never displayed in the UI).

### Fail-open local telemetry & opt-out

Both Google Antigravity (`plugins/token-governor/scripts/token-governor.js`) and Anthropic Claude Code (`plugins/token-governor-claude/scripts/token-governor-claude.js`) record lightweight `v: 1` local hook events (`deny_dup`, `deny_range`, `confirm_read`, and one-time session-size reminder milestones `firewall_80k`, `firewall_115k`, `firewall_135k`, and `worker_135k`) to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl`.

- **Fail-open by design:** Telemetry always runs outside the session state lock, enforces a `< 1 KB` pure-ASCII line limit and `64 MB` per-month file cap, checks for shortcut links (`O_NOFOLLOW` and full parent directory chain validation), and fails silently if the directory is missing, read-only, full, or linked. It never blocks or alters a hook decision.
- **Privacy-preserving:** Events never record file contents, full file paths, or usernames. Workspace labels are derived only from safe non-system workspace basenames plus a short SHA-256 project hash (Claude Code `.claude/worktrees/*` paths normalize back to their parent repository, while home, drive-root, system, `.claude` internal, and temp paths fall back to `General / No Workspace`), and test runs under the OS temporary directory are skipped automatically.
- **Opt-out or custom directory:**
  - Set `TOKEN_GOVERNOR_TELEMETRY=0` (also accepts `false` or `off`) to disable local telemetry completely.
  - Set `TOKEN_GOVERNOR_TELEMETRY_DIR` to a local folder path to write monthly JSONL files to a custom directory.

## Host differences

| Feature | Google Antigravity (`plugins/token-governor/`) | Anthropic Claude Code (`plugins/token-governor-claude/`) |
|---|---|---|
| **Where it runs** | Antigravity editor and `agy` CLI on Windows, macOS, and Linux. | `claude` CLI, IDE extensions, and Claude Desktop's local **Code** tab on Windows, macOS, and Linux. Does **not** run in Claude Desktop's cloud-only **Chat** tab. |
| **File-read tool and range arguments** | `read_file` and `view_file` using `StartLine`, `EndLine`, and `ByteOffset`. | `Read` using `offset`, `limit`, and PDF `pages` (`offset` `0`, `1`, or omitted all start at line `1`). |
| **Hooks used** | 3 hooks: `PreToolUse` (`read_file\|view_file`), `PostToolUse` (`read_file\|view_file`), and `PreInvocation`. | 6 hooks: `SessionStart`, `PreToolUse` (`Read`), `PostToolUse` (`Read`), `PostToolUseFailure` (`Read`), `PreCompact`, and `UserPromptSubmit`. |
| **How main vs helper session is detected** | Inspects the beginning of `transcript_full.jsonl` (`"source": "USER_EXPLICIT"` for main session vs `"type": "PLANNER_RESPONSE"` for helpers). | Checks whether `agent_id` is present on the hook JSON input (absent in main session, present in subagents). |
| **Adaptive read tightening & `115K` notice** | Tightens main-session reads to `16,000` bytes / `300` lines at `80,000` tokens and `8,000` bytes / `150` lines at `115,000` tokens (`8,000`-byte small-tail cap); `PreInvocation` emits a one-time `115,000`-token `metadata.user_markdown` notice (`firewall_115k`) with zero model-context bloat. | Tightens main-session `Read` calls identically at `80,000` (`16,000` bytes / `300` lines) and `115,000` tokens (`8,000` bytes / `150` lines, `8,000`-byte small-tail cap); `UserPromptSubmit` emits the one-time `115,000`-token pre-firewall notice (`firewall_115k`). |
| **Where temporary session state lives** | `<artifactDir>/scratch/.token-governor-<conversationId>.json` (Antigravity's per-session data folder; `"reads"` list, `worker_135k` helper flag, `< 64 KB`, outside the repo). | `<transcriptDir>/.token-governor-state/.token-governor-<sessionKey>.json` (folder holding the session `.jsonl` log; `"entries"` map, `sub_135k` helper flag, `< 96 KB`, outside the repo, with separate keys per subagent). |
| **How permission prompts are preserved** | Returns `"allow"` only for plain single-link files inside `workspacePaths` with zero shortcut links in any parent folder; returns `"ask"` everywhere else; never hooks `run_command`. | Never returns `"permissionDecision": "allow"`; allowed reads exit `0` with `{}` so Claude Code's built-in `allow`, `ask`, and `deny` rules always decide. |
| **How hooks start Node.js** | Antigravity runs `node` directly on `scripts/token-governor.js`, which sets `NoDefaultCurrentDirectoryInExePath=1` on startup. | Runs `scripts/run-hook.sh` via `"shell": "bash"`, which resolves a trusted `node` / `node.exe` outside the open project folder before starting `scripts/token-governor-claude.js`. |
| **Helper built-in tool lists** | `lean-worker` (6 tools): `read_file, edit_file, write_file, run_command, manage_task, send_message`. `lean-auditor` (3 tools): `read_file, run_command, send_message`. | `lean-worker` (8 tools): `Read, Edit, Write, MultiEdit, Grep, Glob, Bash, PowerShell`. `lean-auditor` (5 tools): `Read, Grep, Glob, Bash, PowerShell`. Both exclude `mcp__*` and `ToolSearch`. |
| **Local telemetry & live dashboard** | Emits `v: 1` events to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (opt-out `TOKEN_GOVERNOR_TELEMETRY=0`). Dashboard indexes `~/.gemini/antigravity/brain` (`ide`) and `~/.gemini/antigravity-cli/brain` (`cli`) with separate `ide` and `cli` step-1 helper baselines, supports the `Antigravity` host filter, and disambiguates duplicate folder names while preserving Streamer Mode `Project #N` masking. | Emits matching `v: 1` events to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (opt-out `TOKEN_GOVERNOR_TELEMETRY=0`). Dashboard indexes `~/.claude/projects/<project>/<sessionId>.jsonl` plus subagents (override with `--claude-root`), supports the `Claude Code` host filter, normalizes `.claude/worktrees/*` to the parent repo to merge shared projects, and keeps `claude` step-1 helper baselines isolated from `ide`/`cli`. |

## What you need before you start

Open a terminal window (`Terminal` on macOS or Linux; `Windows Terminal` or `PowerShell 7` on Windows) and check these prerequisites:

1. **Node.js 22 or newer** (required on all systems; tested on Node.js 22, 24, and 26):
   ```sh
   node --version
   ```
   You should see `v22.0.0` or higher (for example, `v22.14.0` or `v24.0.0`). If `node` is missing or older than `v22`, install the current Long-Term Support (LTS) version from [nodejs.org](https://nodejs.org/). Token Governor uses built-in Node.js modules only, so you never need to run `npm install`.
2. **Git** (needed to clone this repository, and on Windows also provides **Git Bash**):
   ```sh
   git --version
   ```
   - **Windows users of Claude Code:** Claude Code runs plugin hooks with `"shell": "bash"`, which requires **Git Bash** (included automatically when you install [Git for Windows](https://gitforwindows.org/)).
3. **At least one supported host:**
   - **Google Antigravity:** Check that `agy` is available by running `agy --version`.
   - **Anthropic Claude Code or Claude Desktop ("Code" tab):** Check that `claude` is available by running `claude --version`, or open Claude Desktop and switch to the **Code** tab (the cloud-only **Chat** tab does not run local Claude Code plugins).
4. **PowerShell 7 (`pwsh`)** *(optional on macOS/Linux; used to run `install.ps1` and `dashboard.ps1`)*:
   ```sh
   pwsh --version
   ```
   You should see `PowerShell 7.0` or higher. Do not run `install.ps1` or `dashboard.ps1` with the older Windows PowerShell 5.1 (`powershell.exe`). On macOS and Linux, PowerShell 7 is optional because you can also run `agy`, `claude`, `node ./dashboard/server.js`, and `node --test` directly.

## Install

### 1. Google Antigravity (Windows, macOS, and Linux)

1. Open a terminal and clone this repository:
   ```sh
   git clone https://github.com/cptjamestiberiouskirk-pixel/token-governor.git
   cd token-governor
   ```
2. Validate the Antigravity plugin bundle in strict mode:
   ```sh
   agy plugin validate ./plugins/token-governor --strict
   ```
3. Install the plugin into `~/.gemini/config/plugins/token-governor`:
   ```sh
   agy plugin install ./plugins/token-governor
   ```
4. Confirm it appears in your installed plugin list:
   ```sh
   agy plugin list
   ```

*(If Antigravity is currently open on Windows and `agy plugin install` reports `Access is denied`, use `pwsh -NoProfile -File ./install.ps1 -Install` in Step 3 below instead.)*

### 2. Claude Code and Claude Desktop ("Code" tab)

> **Claude Desktop note:** Local plugins, `Read` hooks, and custom subagents run in the **Claude Code CLI**, IDE extensions, and the **Claude Desktop "Code" tab**. They do not run in the cloud-only Claude Desktop **"Chat"** tab.

Choose any one of the three methods below:

- **Option A: Inside an open `claude` session (slash commands from GitHub)**
  1. Start `claude` (or open a session in Claude Desktop's **Code** tab).
  2. Run these two slash commands one after the other:
     ```text
     /plugin marketplace add cptjamestiberiouskirk-pixel/token-governor
     /plugin install token-governor@token-governor
     ```
  3. Start a new session (or reload plugins) so `SessionStart` and the `Read` hooks take effect.

- **Option B: From a terminal directly from GitHub**
  1. Run these two commands in your terminal:
     ```sh
     claude plugin marketplace add cptjamestiberiouskirk-pixel/token-governor
     claude plugin install token-governor@token-governor
     ```
  2. Verify the installed plugin and version (`0.3.3`):
     ```sh
     claude plugin list
     ```

- **Option C: From a local clone with `--strict` validation**
  1. Clone the repository and move into its folder:
     ```sh
     git clone https://github.com/cptjamestiberiouskirk-pixel/token-governor.git
     cd token-governor
     ```
  2. Validate both the root marketplace file and the Claude Code plugin bundle in strict mode:
     ```sh
     claude plugin validate . --strict
     claude plugin validate ./plugins/token-governor-claude --strict
     ```
  3. Register the local folder as a marketplace and install the plugin:
     ```sh
     claude plugin marketplace add .
     claude plugin install token-governor@token-governor
     ```

### 3. Cross-Platform PowerShell 7 (`install.ps1`)

With PowerShell 7 (`pwsh`) on Windows, macOS, or Linux, `install.ps1` runs every verification check (pure ASCII bytes, strict `CRLF` line endings on all repo `*.ps1` scripts including `install.ps1` and `dashboard.ps1`, all `143` automated tests across Antigravity, Claude Code, and the local dashboard, and strict CLI validation) before installing, updating, or uninstalling either host bundle:

```powershell
# Install or update the Antigravity bundle (works even while Antigravity is open on Windows)
pwsh -NoProfile -File ./install.ps1 -Install

# Install or update the Claude Code / Claude Desktop ("Code" tab) bundle
pwsh -NoProfile -File ./install.ps1 -InstallClaude

# Install or update both Antigravity and Claude Code in one command
pwsh -NoProfile -File ./install.ps1 -Install -InstallClaude

# Run read-only verification checks without installing or changing system state
pwsh -NoProfile -File ./install.ps1 -Check

# Run headless / CI read-only verification without requiring the agy CLI
pwsh -NoProfile -File ./install.ps1 -Check -SkipAgy

# Remove Token Governor from Antigravity
pwsh -NoProfile -File ./install.ps1 -Uninstall

# Remove Token Governor from Claude Code
pwsh -NoProfile -File ./install.ps1 -UninstallClaude
```

## Updating

First, pull the latest release commits inside your local `token-governor` clone:

```sh
cd token-governor
git pull
```

- **Updating Antigravity on Windows (even while Antigravity is open):**
  When Antigravity is open on Windows, its background process watches `~/.gemini/config/plugins/token-governor` for changes, which can block `agy plugin install` from renaming the folder (`Access is denied`). Running `pwsh -NoProfile -File ./install.ps1 -Install` handles this safely: it runs all tests and `agy plugin validate --strict --json`, temporarily disables `token-governor`, backs up your current plugin files, copies the new files into place via temporary files (rolling back from the backup if any write fails), removes only its own `.install-*` staging folder, turns `token-governor` back on, and confirms the updated version in `agy plugin list --json`. On macOS and Linux, re-run `agy plugin install ./plugins/token-governor`.
- **Updating Claude Code while keeping your installation scope:**
  Claude Code plugins can be installed at `user` scope (for all projects), `project` scope (shared for one repository), or `local` scope (for one repository on your machine). On Windows, running `pwsh -NoProfile -File ./install.ps1 -InstallClaude` reads `claude plugin list --json`, detects every active scope and project folder where `token-governor` is installed, refreshes each one in its original project folder and scope (`user`, `project`, or `local`), and verifies that every entry reports the new version. If you installed from GitHub on macOS, Linux, or Windows without `install.ps1`, update the marketplace and reinstall in your chosen scope:
  ```sh
  claude plugin marketplace update token-governor
  claude plugin uninstall token-governor@token-governor
  claude plugin install token-governor@token-governor
  ```

## Security

- **Zero external packages and zero outbound network calls:** Both hook scripts (`token-governor.js` and `token-governor-claude.js`) and the optional local dashboard (`dashboard/*.js`) use only built-in Node.js modules with zero `npm` dependencies and zero outbound network calls. Hooks never open network sockets or start background daemons. The optional dashboard only runs when you invoke `dashboard.ps1` (or `node ./dashboard/server.js`) and binds strictly to loopback `127.0.0.1`.
- **Hardened local telemetry (opt-out):** Local telemetry in both `token-governor.js` and `token-governor-claude.js` writes `< 1 KB` pure-ASCII JSONL events to `~/.gemini/token-governor-telemetry/events-YYYY-MM.jsonl` (64 MB per-file cap) only after full reparse-point chain validation and `O_NOFOLLOW` open checks, never stores file paths, file contents, or usernames, and can be disabled completely with `TOKEN_GOVERNOR_TELEMETRY=0`.
- **Permission prompts are never skipped for outside files or shortcut links:**
  - In **Antigravity**, `token-governor.js` checks every folder component from the drive root down to the target file before returning `"allow"`. If any folder or file is a symbolic link or Windows folder junction, has multiple hard links (`nlink > 1`), is missing, sits on a network share, or resolves outside your open `workspacePaths`, the hook returns `"ask"` so Antigravity prompts you normally. Terminal execution (`run_command`) is not hooked.
  - In **Claude Code**, `token-governor-claude.js` never returns `"permissionDecision": "allow"`. Allowed reads return `{}` so Claude Code's built-in permission system always enforces your configured `allow`, `ask`, and `deny` rules.
- **Finding Node.js outside your project folder (`scripts/run-hook.sh`):**
  On Windows, older command lookup rules can check the current working directory before `PATH`, and a custom `PATH` can contain `.`, relative folders, Windows network shares (`\\server\share`), or shortcut links pointing inside a project folder. Without protection, opening a downloaded project that contains a fake `node.exe` or helper binary could run untrusted code when a hook fires.
  In the Claude Code bundle, every hook runs through `plugins/token-governor-claude/scripts/run-hook.sh`:
  1. Exports `NoDefaultCurrentDirectoryInExePath=1` immediately.
  2. Locks `PATH` to `/usr/bin:/bin` while running its own shell utilities (`uname`, `cygpath`, `readlink`) so fake helper programs in other folders cannot run.
  3. Walks your original `PATH` entries in order, skipping empty entries, `.`, `..`, relative folders, Windows network share paths (`//server/share`), the current working directory (`$PWD`), the open project folder (`$CLAUDE_PROJECT_DIR`), and any symbolic link whose real target sits inside `$PWD` or `$CLAUDE_PROJECT_DIR`.
  4. Falls back to standard system Node.js directories (`%ProgramFiles%/nodejs`, `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`) if needed, or outputs `{}` and exits `0` if no trusted external `node` binary exists.
  Both `token-governor.js` and `token-governor-claude.js` also set `NoDefaultCurrentDirectoryInExePath=1` at process startup.
- **Optional global Windows hardening:**
  To stop Windows command shells across your user account from searching the current directory before `PATH` when launching programs, run this once in PowerShell 7:
  ```powershell
  [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')
  ```
- **Pull-request review:**
  Changes to this repository go through pull requests. When the ChatGPT Codex connector is enabled on the repository, it runs code review and security review on each pull request; you can request a fresh pass with a pull-request comment `@codex review` or `@codex security review`.

## Repository layout

The repository is organized with shared tests, documentation diagrams, the optional local live dashboard, the PowerShell 7 installer/verifier, and the Claude Code marketplace catalog at the top level, and separate runtime folders under `plugins/` for Antigravity and Claude Code:

```text
token-governor/
|-- .claude-plugin/
|   +-- marketplace.json                     # Root Claude Code marketplace catalog (v0.3.3)
|-- .github/
|   |-- dependabot.yml                       # Monthly update checks for GitHub Actions
|   +-- workflows/
|       +-- tests.yml                        # Ubuntu & Windows CI matrix (Node.js 22, 24, 26)
|-- .gitattributes                           # Enforces CRLF on *.ps1 and LF on *.sh
|-- .gitignore                               # Ignores scratch/, logs, and temporary files
|-- LICENSE                                  # MIT open-source license
|-- README.md                                # Main dual-platform guide and reference
|-- dashboard.ps1                            # PowerShell 7 launcher & verifier for live dashboard
|-- install.ps1                              # Cross-platform PowerShell 7 verifier and installer
|-- dashboard/
|   |-- indexer.js                           # Transcript & telemetry indexer (built-in Node only)
|   |-- pricing.example.json                 # Opt-in local USD rate-card template (copy to pricing.local.json)
|   |-- quota-snapshot.js                    # Opt-in local Antigravity & Claude Code quota snapshot collector
|   |-- savings-engine.js                    # Pure savings math & 4 metric modes
|   |-- server.js                            # Hardened 127.0.0.1 HTTP + SSE server
|   +-- public/                              # Local dashboard web assets (themes, Streamer Mode)
|-- docs/
|   |-- icon-animated.svg                    # Animated 96x96 header icon
|   |-- hero-demo.svg                        # Animated terminal walkthrough
|   |-- architecture-flow.svg                # Step-by-step session flow diagram
|   |-- screen-1-large-file-reads.svg        # Feature 1: line-range limits on large text files
|   |-- screen-2-skipping-repeat-reads.svg   # Feature 2: SHA-256 repeat-read skipping
|   |-- screen-3-chat-size-warnings.svg      # Feature 3: one-time 80K and 135K reminders
|   |-- screen-4-small-helper-agents.svg     # Feature 4: built-in-only helpers & host updates
|   +-- badges/
|       |-- agent-antigravity.svg            # Antigravity header badge
|       |-- agent-claude-code.svg            # Claude Code header badge
|       |-- license-mit.svg                  # MIT license header badge
|       |-- node-22.svg                      # Node.js >= 22 header badge
|       |-- pwsh-7.svg                       # PowerShell 7 header badge
|       +-- release-v0.3.3.svg               # Release v0.3.3 header badge
|-- tests/
|   |-- token-governor.test.js               # 26 Antigravity hook, telemetry & concurrency tests
|   |-- token-governor-claude.test.js        # 38 Claude Code hook, telemetry, CLI & concurrency tests
|   +-- dashboard.test.js                    # 102 dashboard engine, dual-host indexer, SSE & UI tests
+-- plugins/
    |-- token-governor/                      # Runtime bundle installed into Google Antigravity
    |   |-- plugin.json                      # Antigravity plugin manifest (v0.3.3)
    |   |-- hooks.json                       # Connects PreToolUse, PostToolUse, PreInvocation
    |   |-- README.md                        # Antigravity bundle reference
    |   |-- assets/
    |   |   +-- logo.svg                     # Static plugin icon
    |   |-- rules/
    |   |   +-- AGENTS.md                    # Short routing guide loaded into Antigravity
    |   |-- agents/
    |   |   |-- lean-worker.md               # 6-tool helper subagent for edits and tests
    |   |   +-- lean-auditor.md              # 3-tool read-only helper subagent for reviews
    |   +-- scripts/
    |       +-- token-governor.js            # Antigravity hook script (< 120 ms) + local telemetry
    +-- token-governor-claude/               # Runtime bundle installed into Claude Code
        |-- .claude-plugin/
        |   +-- plugin.json                  # Claude Code plugin manifest (v0.3.3)
        |-- hooks/
        |   +-- hooks.json                   # Connects the 6 Claude Code lifecycle hooks
        |-- agents/
        |   |-- lean-worker.md               # 8-tool helper subagent without MCP tool lists
        |   +-- lean-auditor.md              # 5-tool read-only subagent without MCP tool lists
        |-- scripts/
        |   |-- run-hook.sh                  # Shell launcher finding Node.js outside the project
        |   +-- token-governor-claude.js     # Claude Code hook script (< 120 ms) + local telemetry
        +-- README.md                        # Claude Code & Desktop ("Code" tab) reference
```

## Working on this repository

Run all `166` automated tests (`26` Antigravity tests + `38` Claude Code tests + `102` dashboard tests) on Windows, macOS, or Linux using Node.js 22 or newer:

```sh
node --test ./tests/token-governor.test.js ./tests/token-governor-claude.test.js ./tests/dashboard.test.js
```

With PowerShell 7 (`pwsh`), run the read-only verification scripts (checking pure ASCII characters `<= 0x7F` across all repository files, strict `CRLF` line endings on all `*.ps1` scripts including `install.ps1` and `dashboard.ps1`, environment hardening checks, all `tests/*.test.js` suites, dashboard syntax/path checks, and strict CLI validation when `agy`/`claude` are installed):

```powershell
# Full read-only check (includes agy & claude CLI validation)
pwsh -NoProfile -File ./install.ps1 -Check

# Headless / CI read-only check without requiring agy CLI
pwsh -NoProfile -File ./install.ps1 -Check -SkipAgy

# Dashboard-specific read-only check
pwsh -NoProfile -File ./dashboard.ps1 -Check
```

On GitHub, `.github/workflows/tests.yml` runs on every pull request and push to `main` across **Ubuntu Linux** and **Windows** on **Node.js 22, 24, and 26**, verifying pure ASCII bytes, strict `CRLF` on all `*.ps1` files and `LF` on `*.sh` files, all `166` automated tests (including `tests/token-governor.test.js`, which checks zero personal machine paths across non-ignored repository files), `dashboard.ps1 -Check` (dashboard ASCII, `dashboard.ps1` strict `CRLF`, JS syntax, and CSP checks), and `install.ps1 -Check -SkipAgy`.

## Troubleshooting

- **`Access is denied` or leftover `.install-*` folders when running `agy plugin install` on Windows:**
  While Antigravity (`language_server.exe`) is open on Windows, it watches `~/.gemini/config/plugins/token-governor`, which can stop `agy plugin install` from renaming the folder and leave behind a temporary `.install-*` folder. Running `pwsh -NoProfile -File ./install.ps1 -Install` updates the files in place and cleans up its own staging folder automatically. If an earlier manual `agy plugin install` command left a `.install-*` folder behind, remove it and run `install.ps1`:
  ```powershell
  Remove-Item -Path "$HOME\.gemini\config\plugins\.install-*" -Recurse -Force
  pwsh -NoProfile -File ./install.ps1 -Install
  ```
- **Claude Code hooks do not run on Windows or in Claude Desktop:**
  1. In Claude Desktop, confirm you are in the local **Code** tab (the cloud-only **Chat** tab does not run local Claude Code plugins or hooks).
  2. On Windows, confirm **Git Bash** is installed (`git --version`) and **Node.js 22+** is installed outside your project folder (`node --version`). Every Claude Code hook declares `"shell": "bash"` and launches `scripts/run-hook.sh`.
  3. Start a new Claude Code session after installing or updating the plugin so `SessionStart` and hook registrations reload.
- **`install.ps1 -Check` warns that `NoDefaultCurrentDirectoryInExePath` is not set:**
  Token Governor's own launchers (`run-hook.sh`, `token-governor.js`, and `token-governor-claude.js`) already set `NoDefaultCurrentDirectoryInExePath=1` for themselves. Setting it at `User` scope protects other command-line tools on your Windows account as well:
  ```powershell
  [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')
  ```

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Jim Burke.

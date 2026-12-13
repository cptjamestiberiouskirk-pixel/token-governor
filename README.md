<div align="center">

<img src="docs/icon-animated.svg" alt="Token Governor icon" width="96" height="96">

# Token Governor

**A plugin for the Antigravity coding editor that cuts AI token usage by 60 to 80% on Windows, macOS, and Linux. It makes the AI agent read large files in smaller pieces, stops it from reading the exact same unchanged lines twice, and uses smaller helper chats for big jobs, while keeping your chosen AI model and all normal permission prompts.**

[![Tests](https://github.com/cptjamestiberiouskirk-pixel/token-governor/actions/workflows/tests.yml/badge.svg)](https://github.com/cptjamestiberiouskirk-pixel/token-governor/actions/workflows/tests.yml)
[![Release v0.1.2](docs/badges/release-v0.1.2.svg)](https://github.com/cptjamestiberiouskirk-pixel/token-governor/releases)
[![License: MIT](docs/badges/license-mit.svg)](LICENSE)
[![Node.js >=22](docs/badges/node-22.svg)](#what-you-need)
[![Antigravity Plugin](docs/badges/agent-antigravity.svg)](plugins/token-governor/README.md)
[![PowerShell 7 Installer](docs/badges/pwsh-7.svg)](#installation-and-verification)

[Why](#why) | [What changes](#what-changes-with-token-governor-installed) | [Features](#features) | [How it works](#how-all-the-pieces-fit-together) | [What you need](#what-you-need) | [Install](#installation-and-verification) | [Repository layout](#repository-layout) | [Security review](#security-review) | [Troubleshooting](#troubleshooting) | [License](#license)

</div>

<div align="center">
  <img src="docs/hero-demo.svg" alt="Animated terminal walkthrough of Token Governor 0.1.2: blocking a full read of a 68 KB file, allowing lines 1 to 600 and saving its SHA-256 fingerprint, blocking a repeat read of the unchanged lines, showing a one-time warning at 82,000 tokens, and running install.ps1 -Check" width="880">
  <p><em>Reading a large file in 600-line pieces, skipping a repeat read of unchanged lines, showing a one-time reminder when the chat passes 80,000 tokens, and running the built-in check script.</em></p>
</div>

## Why

If you are new to AI coding tools, here are the four ideas behind this plugin:

- **What Antigravity and a coding agent are:** Antigravity is a code editor (with a command-line tool named `agy`) that includes an AI coding agent. You type a request in a chat (such as "fix the failing login test"), and the agent opens files in your project, edits code, and runs terminal commands to test its work.
- **What tokens are, and why one big file read costs you on every step:** AI models read and bill text in small pieces of words called **tokens** (one token is roughly 4 characters, or about three-quarters of an English word). An AI model does not remember previous steps on its own. Every time the agent takes another step, Antigravity has to re-send **everything in the chat so far**: your messages, the tool instructions, and every file the agent has opened. If the agent opens an entire 1,800-line file on step 2 when it only needed 30 lines, those extra 1,770 lines get re-sent, and billed again, on step 3, step 4, step 5, and every step after.
- **What a hook is:** A **hook** is a small script that Antigravity runs automatically right before or right after an action (for example, right before the agent opens a file, or right before the next chat step is sent to the AI model). A hook can let the action continue, stop it with a short message telling the agent what to do instead, or add a one-time reminder.
- **What a helper agent is:** For larger multi-file jobs, your main chat (which Antigravity calls the *Coordinator*) can start a **helper agent** (which Antigravity calls a *subagent*): a separate, temporary chat that handles one piece of work and sends back a short summary, keeping all its intermediate file reads out of your main chat.

Written instructions alone ("please only read the lines you need") fade as a chat gets long: agents still open whole files, read the exact same unchanged file twice a few minutes apart, read files again right after a helper agent already checked them, and start helper agents loaded with long lists of extra plug-in tools they never use.

Token Governor fixes those habits with three fast Node.js hooks (`scripts/token-governor.js`, finishing in under `120` milliseconds), one short routing guide (`rules/AGENTS.md`), and two lightweight helper agents (`lean-worker` and `lean-auditor`). It uses only built-in Node.js features (no downloaded `npm` packages, no background servers, and no internet calls), keeps your chosen AI model, keeps Antigravity's normal permission prompts, and works side by side with `trailmark-antigravity`.

## What changes with Token Governor installed

| Situation | Normal Antigravity chat | With Token Governor installed |
|---|---|---|
| **Opening a large text file** | A single `read_file` call can pull up to 800 lines (about 46 KB) into the chat even when the agent only needs one function | Files over `32,000` bytes in the main chat must specify a `StartLine` and `EndLine` of at most `600` lines (`36,000` bytes and `800` lines in helper agents) |
| **Reading the same unchanged file twice** | The agent often opens the exact same lines again a few steps later, adding a second copy of identical text to the chat | Calculates a SHA-256 fingerprint of the file (`<= 5 MB`); if the file has not changed on disk, blocks the repeat read and points to the step that already read it |
| **Editing a file and reading it again** | Static caches can serve old text or block legitimate re-reads after an edit | Changing even 1 character on disk changes the SHA-256 fingerprint, clears older entries for that file, and lets the agent read the updated file right away |
| **Files outside your project folder** | A carelessly written hook that returns `"allow"` on every path would skip Antigravity's built-in permission prompt | Returns `"allow"` only for normal files inside your open project folder with no shortcut links in their path; returns `"ask"` everywhere else and never hooks terminal commands |
| **Starting a helper agent** | Default helper agents (`self`) receive tool descriptions for every extra plug-in server (MCP) connected to your editor (`~25,800+` tokens on step 1 alone) | `lean-worker` (6 tools) and `lean-auditor` (3 tools) load only core file and terminal tools (`~13,500` to `16,800` tokens on step 1) while keeping the same AI model |
| **After a helper agent finishes** | The main chat often re-opens every file the helper just edited or checked, doubling the main chat's size | The helper sends back exact `file:line` references (`<= 650` tokens), and the main chat uses them without reading those files a second time (`-57.7%` total main-chat tokens in 4-step comparisons) |
| **When a long chat fills up** | Token usage climbs past 80,000 and 135,000 tokens with no automatic check, risking per-minute API rate limits | Shows a one-time reminder at `80,000` tokens and `135,000` tokens, and resets automatically when Antigravity summarizes the chat or usage drops below `65,000` |

## Features

### 1. Reading large files in pieces (and keeping permission prompts intact)

<div align="center">
  <img src="docs/screen-1-large-file-reads.svg" alt="Reading large files in pieces: main chat 32 KB and 600-line limit vs helper agent 36 KB and 800-line limit, images exempt while SVG XML text uses line ranges, and outside files or shortcut folders falling back to Antigravity's normal ask prompt" width="880">
  <p><em>Small files open normally; large text files must request a specific line range, and files outside your project still ask for your permission.</em></p>
</div>

- **Telling the main chat apart from a helper agent:** Before a file opens (`--pre-read`), the script reads the start of the session's chat log (`transcript_full.jsonl`, up to the first `512 KB` in `64 KB` pieces). If the log starts with a message you typed (`"source": "USER_EXPLICIT"`), it is your **main chat**: text files up to `32,000` bytes open all at once, and larger text files must pass `StartLine` and `EndLine` covering at most `600` lines. If the log starts directly with an agent step (`"type": "PLANNER_RESPONSE"`), it is a **helper agent**, which gets a slightly larger `36,000`-byte and `800`-line limit for hands-on code edits and reviews.
- **Images and binary files open normally; `.svg` files still use line ranges:** Images (`.png`, `.jpg`, `.webp`), PDFs, audio/video files, `.zip` archives, fonts, programs, and any file containing a zero byte (`0x00`) in its first `8 KB` cannot be read by line number, so they skip the line-range rule. `.svg` graphics are plain XML text that can grow large, so `.svg` files over the byte limit still require `StartLine` and `EndLine`.
- **Never weakens Antigravity's permission prompts:** When a hook returns `{"decision": "allow"}`, Antigravity skips asking the user for permission on that file read. Token Governor returns `"allow"` **only** when every parent folder from the drive root down to the file is a real folder (no symbolic links or Windows folder junctions), the opened file is a plain single-link file (`nlink <= 1`), and its real path on disk sits inside your open project (`workspacePaths`). For any file outside the project, missing file, shortcut link, multi-link file, or network path, Token Governor returns `{"decision": "ask"}` so Antigravity shows its normal permission prompt. Terminal commands (`run_command`) are not hooked at all.

### 2. Skipping repeat reads of files that have not changed

<div align="center">
  <img src="docs/screen-2-skipping-repeat-reads.svg" alt="Skipping repeat reads of unchanged files: saving a 15-second hold before reading, confirming after a clean read or undoing on an error, blocking unchanged repeat reads by SHA-256 fingerprint, allowing right away after a 1-byte edit, and storing up to 512 entries under 64 KB" width="880">
  <p><em>Each read saves a SHA-256 fingerprint of the file and line range. Unchanged repeat reads are blocked; editing even one character on disk allows reading again right away.</em></p>
</div>

- **Checking a file's exact bytes with a SHA-256 fingerprint:** For regular files up to `5 MB`, Token Governor calculates a **SHA-256 fingerprint** (a math code computed from every byte in the file) and combines it with the file's real path, `StartLine`, `EndLine`, and `ByteOffset` into a 40-character key.
- **Two-step recording so failed reads never block retries:**
  1. **Before the read (`PreToolUse --pre-read`):** If the exact same key was already confirmed earlier in the chat, or is already being read in parallel within the last `15` seconds, the hook blocks the duplicate read and tells the agent which step already holds that text. Otherwise, it saves a temporary `15`-second `pending` hold.
  2. **After the read (`PostToolUse --post-read`):** If the read succeeded with no error, the hook upgrades `pending` to `confirmed`. If the read failed or you declined a permission prompt, it deletes the `pending` hold right away so trying again is never blocked. The hook always outputs `{}` and never alters the file contents returned to the agent.
- **Instant updates when a file changes on disk:** Modifying even 1 byte in a file changes its SHA-256 fingerprint, so the next read goes straight through. Recording the new fingerprint also clears out older fingerprints for that file, so if you later undo an edit (changing a file from `A` to `B` and back to `A`), reading `A` again is allowed as expected.
- **Small, crash-safe scratch file:** Read records are stored in Antigravity's temporary session folder (`<artifactDir>/scratch/.token-governor-<conversationId>.json`), capped at `512` entries and under `64 KB`. Updates use a `.lock` file and write to a temporary file before renaming into place, so even 8 parallel reads finishing at the same millisecond never corrupt the file.

### 3. One-time warnings as the chat fills up

<div align="center">
  <img src="docs/screen-3-chat-size-warnings.svg" alt="One-time warnings as the chat fills up: chat size meter showing under 60,000 tokens in the main chat, 80,000-token helper reminder, 135,000-token main chat and helper wrap-up limits, saving the flag before showing the message so it never repeats, and resetting after chat summarization" width="880">
  <p><em>Before each model step, the hook checks how many tokens the chat has used and shows a single reminder when crossing 80,000 or 135,000 tokens.</em></p>
</div>

- **Checking the current chat size (`PreInvocation --pre-invocation`):** Right before Antigravity sends the next step to the AI model, the script reads the end of `transcript_full.jsonl` (the last `256 KB`, or `1 MB` if needed, capped at `750` milliseconds) to add up the latest token count (`input_tokens + cache_read_tokens + output_tokens`) plus an estimate of any new text added after the last model reply (capped at `25,000` tokens).
- **Three clear milestones:**
  - **Under `60,000` tokens:** The chat is still small; no message is added.
  - **`80,000` tokens in the main chat:** Adds one reminder to keep direct reads small (`<= 600` lines) and hand multi-file work to `lean-worker` or `lean-auditor`.
  - **`135,000` tokens:** In the **main chat**, adds one firmer reminder to delegate remaining multi-file reads, edits, and reviews to fresh helper agents (at most 2 heavy helpers at once, staying safely under per-minute API rate limits). In a **helper agent**, adds one reminder to finish its current check without opening more full files and send back a short (`<= 650`-token) summary so a fresh helper can take the next stage if needed.
- **Saves the record first so warnings never get stuck in a loop:** The hook writes `"coord_80k": true` (or `135k`) to the session's scratch `.json` file *before* returning the reminder text. If the scratch folder is missing or read-only and the record cannot be saved, the hook returns `{}` (nothing) rather than risking the same reminder showing up on every single step.
- **Resets when Antigravity summarizes the chat:** When a long chat gets summarized to free up space, Antigravity writes a `# Resuming from a compaction` marker in the log. Token Governor detects that marker (while ignoring unrelated `# Browser Session Checkpoint` markers) and clears the old read list and warning flags once, since earlier file reads are no longer verbatim in the shortened chat. Warning flags also clear automatically if the chat's token count drops back below `65,000`.

### 4. Knowing when a helper agent saves tokens, and updating while Antigravity is open

<div align="center">
  <img src="docs/screen-4-small-helper-agents.svg" alt="When to use smaller helper agents and updating on Windows: rules for working in the main chat vs starting a helper, step-1 token comparison between default helpers and lean-worker or lean-auditor, 57.7 percent main-chat token reduction in 4-step tasks, and install.ps1 updating files in place while Antigravity is open" width="880">
  <p><em>Quick tasks stay in the main chat; larger tasks go to stripped-down helper agents whose file:line reports save the main chat from reading those files again.</em></p>
</div>

- **When starting a helper costs more than doing the task directly (`rules/AGENTS.md`):** Every helper agent starts a brand-new conversation that has to load system instructions and tool descriptions (`~13,500` to `14,700` tokens on step 1). If your main chat is still under `60,000` tokens and the task takes `5` steps or fewer with under `45,000` tokens (`~160 KB`) of file or command output, doing it directly in the main chat (reading 600-line pieces in parallel or running a quick search script) uses fewer total tokens than starting a helper. Once the main chat reaches `60,000+` tokens, reads `45,000+` tokens of data, or spans `6+` steps (`edit + test + review`), handing the work to a helper agent saves tokens on every remaining step.
- **Two smaller helper agents without extra plug-in tool lists:** Many developers connect extra tool servers to Antigravity (called *MCP servers*, such as browser automation, documentation search, or 3D tools). A default helper agent (`self`) loads all of those tool descriptions into its prompt (`~25,800+` tokens before doing any work). Token Governor provides two helper agents that keep your chosen AI model (`Model: "inherit"`) while loading only built-in tools:
  - **`lean-worker`** (`~14,700` tokens on step 1): 6 tools (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `send_message`) for writing code, running scripts, and verifying tests.
  - **`lean-auditor`** (`~13,500` tokens on step 1): 3 tools (`read_file`, `run_command`, `send_message`) for read-only code search, diff review, and inspection without changing files.
- **No double-reading after a helper finishes:** Each helper sends back one short report (`<= 650` tokens) with exact `file:line` references for every check and edit it verified. Because those line numbers were just verified by the helper's tools, `rules/AGENTS.md` instructs the main chat not to open and read all of those files a second time (at most 1 targeted line-range check if something is unclear). In a 4-step multi-file test (`MultiTurnDelegated`), this cut cumulative main-chat tokens by **57.7%** (`858,000 -> 363,000`) and peak single-step tokens by **39.5%** (`121,000 -> 73,000`).
- **Updating on Windows while Antigravity is open (`install.ps1`):** Normally, running `agy plugin install` while Antigravity is open on Windows can fail with `Access is denied` because Antigravity watches the `~/.gemini/config/plugins/token-governor` folder for changes and blocks Windows from renaming the folder. `install.ps1 -Install` handles this automatically: it runs all tests and `agy plugin validate --strict --json` first, turns `token-governor` off briefly, backs up the existing plugin files, copies the new files into place, cleans up only its own temporary `.install-*` folder, turns `token-governor` back on, and confirms the active version in `agy plugin list --json`.

## How all the pieces fit together

<div align="center">
  <img src="docs/architecture-flow.svg" alt="Step-by-step diagram of Token Governor: reading the chat log before each model step to check token count, choosing between the main chat and smaller helper agents, checking file path, line range and SHA-256 fingerprint before each read, confirming or undoing the record after the read, and returning a short file:line report from helpers" width="880">
</div>

Here is what happens during one turn in Antigravity once the plugin is installed:

1. **Before the model is called (`PreInvocation --pre-invocation`):** Antigravity runs `token-governor.js --pre-invocation`. The script checks the end of `transcript_full.jsonl` for the current token count (and checks whether the chat was just summarized). If the chat just crossed `80,000` or `135,000` tokens, it records that milestone in `<artifactDir>/scratch/.token-governor-<id>.json` and adds a one-time reminder.
2. **Choosing how to run the task (`rules/AGENTS.md`):** For a quick task while the main chat is under `60,000` tokens, the main chat reads bounded line ranges directly. For a larger or multi-step task, it starts `lean-worker` or `lean-auditor`.
3. **Before a file is opened (`PreToolUse --pre-read`):** Whenever the main chat or a helper calls `read_file` or `view_file`, Antigravity runs `token-governor.js --pre-read`. The script checks that the path is a plain file inside your project (`"allow"` inside, `"ask"` outside), enforces the `600`-line (`32 KB`) or `800`-line (`36 KB`) range limit on large text files, checks the file's SHA-256 fingerprint against `.token-governor-<id>.json` to block unchanged repeat reads, and places a `15`-second `pending` hold.
4. **The file opens:** Antigravity reads only the requested lines (or shows its normal approval prompt if the hook returned `"ask"`).
5. **After the read finishes (`PostToolUse --post-read`):** Antigravity runs `token-governor.js --post-read`. A clean read upgrades the `pending` hold to `confirmed` (and drops older fingerprints if that file was recently edited); a failed or declined read removes the `pending` hold so the agent can try again.
6. **Helper summary (`send_message`):** When a helper agent finishes, it sends back a `<= 650`-token summary with `file:line` references, and the main chat continues without re-reading those files.

## What you need

| Requirement | What it is used for | Notes |
|---|---|---|
| **Node.js 22 or newer** (tested on Node 22, 24, and 26) | Runs the hook script (`token-governor.js`) and the automated test suite on Windows, macOS, and Linux | Uses built-in Node.js modules only; nothing to install with `npm` |
| **Antigravity IDE / `agy` CLI** | Validates, installs, and runs the plugin | Installs to `~/.gemini/config/plugins/token-governor` |
| **PowerShell 7 (`pwsh`)** | Runs `install.ps1` (`-Check`, `-Install`, `-Uninstall`) on Windows | Optional on macOS and Linux, where `agy` and `node --test` run directly |

## Installation and verification

### Windows, macOS, and Linux (using the `agy` command-line tool, Node.js 22+)

Download the repository with `git`, check the plugin folder, and install it into Antigravity:

```sh
git clone https://github.com/cptjamestiberiouskirk-pixel/token-governor.git
cd token-governor
agy plugin validate ./plugins/token-governor --strict
agy plugin install ./plugins/token-governor
```

### Windows PowerShell 7 (`pwsh`) installer and check script

From the `token-governor` folder on Windows, run all tests and install (or update the plugin even while Antigravity is open):

```powershell
pwsh -NoProfile -File ./install.ps1 -Install
```

Run the read-only checks by themselves (verifies pure ASCII characters, `CRLF` Windows line endings on `install.ps1`, all 22 automated tests, and `agy plugin validate --strict --json`):

```powershell
pwsh -NoProfile -File ./install.ps1 -Check
```

Remove the plugin from Antigravity:

```powershell
pwsh -NoProfile -File ./install.ps1 -Uninstall
```

### Running the automated tests directly

You can run the 22 built-in tests on Windows, macOS, or Linux without installing anything extra:

```sh
node --test ./tests/token-governor.test.js
```

On GitHub, `.github/workflows/tests.yml` runs automatically on every pull request and push to `main` on Ubuntu Linux and Windows across Node.js 22, 24, and 26, checking that every tracked file contains only standard ASCII characters (`<= 0x7F`), `install.ps1` keeps Windows `CRLF` line endings, no personal computer paths appear in any file, and all 22 tests pass.

## Repository layout

Tests, diagrams, GitHub workflows, and `install.ps1` live at the top of the repository so `agy plugin install ./plugins/token-governor` copies only the small runtime folder (`plugins/token-governor/`) into `~/.gemini/config/plugins/token-governor/`:

```text
token-governor/
|-- .github/
|   |-- dependabot.yml                       # Monthly update checks for GitHub Actions
|   +-- workflows/
|       +-- tests.yml                        # Automated Linux & Windows tests (Node 22/24/26)
|-- .gitattributes                           # Keeps CRLF line endings on install.ps1
|-- .gitignore
|-- LICENSE                                  # MIT open-source license
|-- README.md
|-- install.ps1                              # PowerShell 7 checker & Windows installer
|-- docs/
|   |-- icon-animated.svg                    # Animated 96x96 meter icon
|   |-- hero-demo.svg                        # Animated terminal walkthrough
|   |-- screen-1-large-file-reads.svg        # Feature 1: reading large files in pieces
|   |-- screen-2-skipping-repeat-reads.svg   # Feature 2: skipping unchanged repeat reads
|   |-- screen-3-chat-size-warnings.svg      # Feature 3: one-time chat size warnings
|   |-- screen-4-small-helper-agents.svg     # Feature 4: smaller helper agents & Windows update
|   |-- architecture-flow.svg                # Step-by-step diagram of how the plugin runs
|   +-- badges/                              # Local SVG header badges
|-- tests/
|   +-- token-governor.test.js               # 22 automated tests (node --test)
+-- plugins/
    +-- token-governor/                      # Runtime folder installed into Antigravity
        |-- plugin.json                      # Plugin name, version (0.1.2), and metadata
        |-- hooks.json                       # Connects the 3 hooks to Antigravity events
        |-- README.md                        # Short reference bundled with the plugin
        |-- assets/
        |   +-- logo.svg                     # Static plugin icon
        |-- rules/
        |   +-- AGENTS.md                    # Short routing guide loaded by the agent
        |-- agents/
        |   |-- lean-worker.md               # 6-tool helper agent for coding and tests
        |   +-- lean-auditor.md              # 3-tool read-only helper agent for reviews
        +-- scripts/
            +-- token-governor.js            # Node.js hook script (< 120 ms, built-in modules)
```

## Security review

Send changes through pull requests. When the ChatGPT Codex connector has access to this repository, it runs its code review and security review on each PR; request a new round with a PR comment `@codex review` or `@codex security review`.

## Troubleshooting

- **`Access is denied` or leftover `.install-*` folders when running `agy plugin install` on Windows:**
  While the Antigravity editor (`language_server.exe`) is open on Windows, it keeps an open watch on `~/.gemini/config/plugins/token-governor`, which can stop `agy plugin install` from renaming the folder and leave behind a temporary `.install-*` staging folder. Running `pwsh -NoProfile -File ./install.ps1 -Install` avoids this automatically by copying the verified files in place and cleaning up its own staging folder. If an earlier manual `agy plugin install` command left a `.install-*` folder behind, remove it and run the installer:
  ```powershell
  Remove-Item -Path "$HOME\.gemini\config\plugins\.install-*" -Recurse -Force
  pwsh -NoProfile -File ./install.ps1 -Install
  ```
- **Windows `NoDefaultCurrentDirectoryInExePath` setting:**
  By default, older Windows command shells (`cmd.exe`) look in the current folder before `PATH` when starting a program, which is unsafe if a downloaded project folder contains a fake `node.exe`. `token-governor.js` turns on `NoDefaultCurrentDirectoryInExePath=1` automatically when it starts. To turn on the same protection for your Windows user account before `cmd.exe` even launches Node:
  ```powershell
  [Environment]::SetEnvironmentVariable('NoDefaultCurrentDirectoryInExePath', '1', 'User')
  ```

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Jim Burke.

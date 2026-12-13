# Token Governor Plugin Reference

Token Governor is a plugin for the Antigravity code editor (`agy`) that cuts AI token usage by 60 to 80% on Windows, macOS, and Linux. It uses only built-in Node.js modules (no extra `npm` packages, background servers, or internet calls), keeps your chosen AI model (`Model: "inherit"`), keeps Antigravity's normal permission prompts and terminal sandbox settings, and works side by side with `trailmark-antigravity`.

## Files Included in This Plugin

- `hooks.json` and `scripts/token-governor.js`:
  - **Before opening a file (`PreToolUse` on `read_file` and `view_file`, `--pre-read`):**
    - Keeps Antigravity's normal permission prompts intact: returns `"allow"` only for plain single-link files sitting directly inside your open project folders (`workspacePaths`) with no shortcut links or folder junctions in their path, and returns `"ask"` for files outside your project, missing files, or linked paths.
    - Stops repeat reads of unchanged files (`<= 5 MB`) by computing a SHA-256 fingerprint of the file bytes and combining it with the file path, `StartLine`, `EndLine`, and `ByteOffset`. Places a 15-second `pending` hold while a read runs.
    - Requires large text files to be read in smaller pieces (`StartLine` and `EndLine` covering at most `600` lines on text files over `32,000` bytes in your main chat, and at most `800` lines on text files over `36,000` bytes in helper agents). Images, PDFs, audio/video, archives, and binary files open normally; `.svg` files are plain XML text and still use line ranges when large.
  - **After opening a file (`PostToolUse` on `read_file` and `view_file`, `--post-read`):**
    - Always outputs `{}` and never alters the file text returned to the agent.
    - Marks the `pending` hold as `confirmed` when the read succeeds with no error, or deletes the `pending` hold right away if the read failed or was declined so trying again is never blocked.
  - **Before each model step (`PreInvocation`, `--pre-invocation`):**
    - Reads the end of the session's chat log (`transcript_full.jsonl`) to check how many tokens the chat has used so far, saves the warning flag to the session's scratch `.json` file first so a reminder never repeats in a loop, and adds one reminder at `80,000` tokens and `135,000` tokens in the main chat (or `135,000` tokens in a helper agent).
    - Clears the saved read list and warning flags automatically once after Antigravity summarizes a long chat (`# Resuming from a compaction`).
- `agents/lean-worker.md`: Helper agent for editing files, running commands, and checking tests, loaded with only 6 built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `send_message`) and no extra plug-in (MCP) tool lists.
- `agents/lean-auditor.md`: Read-only helper agent for searching code, reviewing diffs, and checking docs, loaded with only 3 built-in tools (`read_file`, `run_command`, `send_message`) and no extra plug-in (MCP) tool lists.
- `rules/AGENTS.md`: Short (`< 3 KB`) guide telling the main chat when to handle quick tasks directly (`<= 5` steps and `< 45,000` tokens while the main chat is under `60,000` tokens), when to hand larger tasks to `lean-worker` or `lean-auditor` without re-reading files the helper already checked (`file:line` summary `<= 650` tokens), and which commands need host terminal access on Windows.

## Installing or Updating From the Repository

From the top of the `token-governor` repository, `agy plugin install` copies `plugins/token-governor/` into `~/.gemini/config/plugins/token-governor/` on Windows, macOS, or Linux:

```sh
agy plugin install ./plugins/token-governor
```

On Windows with PowerShell 7 (`pwsh`), `install.ps1 -Install` runs the ASCII, `CRLF`, `node --test`, and `agy plugin validate --strict` checks first and updates the files in place even while Antigravity is open:

```powershell
pwsh -NoProfile -File ./install.ps1 -Install
```

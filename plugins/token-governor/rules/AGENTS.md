# Token Governor Routing & Context Discipline

## 1. Inline vs Delegated Routing (Joint Pareto Gate)

- **Inline path (`<= 3` turns and `< 18K` tokens of file/tool output):**
  - Read targeted sections with bounded `read_file(StartLine, EndLine)` (`<= 400`-line spans on text files `> 24 KB`).
  - Consolidate multi-file searches, validations, or inspections into one `scratch/*.mjs` or `scratch/*.ps1` script. Redirect verbose test/build output (`> 8 KB`) to `scratch/*.log` and print only concise summary and failure lines.
  - Do not spawn a cold subagent for 1-3 turn micro-lookups.
- **Delegated path (`>= 4` turns, `>= 18K` tokens of file/tool data, or Coordinator context `>= 80K` tokens):**
  - Delegate implementation, multi-file edits, and test runs to `lean-worker`, read-only code/doc audits and diff reviews to `lean-auditor`, or multi-stage pipelines to `run_workflow`.
  - Cap concurrent heavy subagents at `<= 2` to stay well under Tier-1 60-second TPM rate limits.
  - Start a fresh `lean-worker` or `lean-auditor` per review/fix round once a worker exceeds `120K` tokens instead of extending a bloated subagent via `send_message`.

## 2. Model, Tab & Permission Preservation

- Keep `Model: "inherit"` on subagents unless the user explicitly asks for another model (`browser` retains its built-in default).
- Keep all work inside the active conversation tab; never call `ConversationService/CreateConversation` to open background top-level tabs.
- Never hand-edit `~/.gemini/config/config.json` or invoke restricted state-mutation RPCs (`JetboxWriteState`, `DeletePlugin`, `InstallCustomization`) from `run_command`.

## 3. Windows Sandbox Exceptions (`<terminal_sandbox>`)

- Run preparation, build, lint, and unit-test commands inside the sandbox (`BypassSandbox: false`) using `pwsh` (never `powershell.exe`).
- Go directly to `BypassSandbox: true` (avoiding guaranteed fail-then-retry double turns) **only** for commands deterministically blocked by the Windows sandbox:
  1. `agy` CLI invocations (`agy plugin ...`).
  2. Package-mutating `pnpm` subcommands (`install`, `add`, `remove`, `update`, `dlx`, `create`).
  3. `node` invocations of scripts located under `C:\Users\willi\.gemini\`.

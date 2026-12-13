# Token Governor Routing & Context Discipline

## 1. Inline vs Delegated Routing (Joint Pareto Gate)

- **Cold-Coordinator inline path (`< 60K` Coordinator context, `<= 5` turns, and `< 45K` tokens / `~160 KB` of file/tool output):**
  - Execute inline without spawning a subagent.
  - Batch independent `read_file(StartLine, EndLine)` calls in parallel in the same turn with `<= 600`-line spans (for example `1-600`, `601-1200`, `1201-1800` on text files `> 32 KB` or of unknown size) instead of spending a pre-flight `run_command` turn just to check file sizes or triggering unbounded-read denials.
  - Consolidate multi-file searches or validations into one `scratch/*.mjs` or `scratch/*.ps1` script. Redirect verbose test/build output (`> 8 KB`) to `scratch/*.log` and print only concise summary and failure lines.
- **Delegated path (`>= 60K` Coordinator context, `>= 45K` tokens / `~160 KB` of file/tool data, or multi-stage `edit + test + review` / `>= 6`-turn workflows):**
  - Delegate implementation, multi-file edits, and test runs to `lean-worker`, read-only code/doc audits and diff reviews to `lean-auditor`, or multi-stage pipelines to `run_workflow`.
  - **Single-Owner Delegation:** Brief `lean-auditor` and `lean-worker` to return a compact `<= 650`-token `file:line` evidence digest (never an exhaustive full-file rewrite). Under one-owner-per-check, their tool-verified `file:line` citations satisfy same-turn read verification, so the Coordinator must not re-read those audited or edited files (at most 1 bounded `read_file` spot-check if a concrete ambiguity or contradiction exists).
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
  3. `node` invocations of scripts located under `~/.gemini/` (`%USERPROFILE%\.gemini\` on Windows).

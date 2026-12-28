# ai-log-clean

> **Status: early development (pre-0.1).** API and defaults may change without notice. Use `--dry-run` first.

Trim old session logs from Claude Code, Codex CLI, GitHub Copilot CLI, Cursor Agent, opencode, Grok, and Antigravity CLI (Google's `agy`). Cross-platform daily auto-clean with configurable retention.

These AI coding CLIs persist every conversation as a "rollout" / session file under your home directory so they can resume past chats. Most of them have **no built-in retention**, so the files accumulate forever — gigabytes after a few months of heavy use. `ai-log-clean` runs once a day, walks the session directories of every supported provider, and **archives** anything older than the configured retention (default 60 days). Actual deletion only happens when you pass `--delete`.

Japanese: [README.ja.md](./README.ja.md)

## Quick start

You don't install this package. Run it straight from GitHub.

Requires Node.js 22 or later, which includes `npx` (the scheduled job also runs through `npx`).

```sh
# Try it (does not modify anything)
npx -y github:ishizakahiroshi/ai-log-clean --dry-run

# Bun users — bunx works too, but it caches GitHub specs aggressively
# (see "Distribution model" below if you stop seeing new commits)
bunx github:ishizakahiroshi/ai-log-clean --dry-run

# See current sizes / oldest files per provider
npx -y github:ishizakahiroshi/ai-log-clean list

# Install a daily 12:00 cleanup with 60-day retention
npx -y github:ishizakahiroshi/ai-log-clean install --at 12:00 --retention-days 60

# Pause without losing your config
npx -y github:ishizakahiroshi/ai-log-clean disable
npx -y github:ishizakahiroshi/ai-log-clean enable

# Self-check (Node, npx, schedule, config, providers)
npx -y github:ishizakahiroshi/ai-log-clean doctor

# Remove the schedule and (optionally) ~/.ai-log-clean: config, logs,
# everything still in quarantine and the list of restored logs
npx -y github:ishizakahiroshi/ai-log-clean uninstall
npx -y github:ishizakahiroshi/ai-log-clean uninstall --purge
```

`npx -y` is the recommended runner — it fetches the GitHub HEAD on every
invocation, so a fix on `main` reaches you on the next run. `-y` skips the
"download and run" prompt, which matters when the scheduler triggers it.

`install` detects your OS and registers a user-scope scheduled job — no `sudo`, no UAC prompt:

- **Windows** — Task Scheduler entry that invokes `wscript.exe` with a bundled `run-hidden.vbs`, so no console window flashes at noon.
- **macOS** — `LaunchAgent` plist under `~/Library/LaunchAgents/`.
- **Linux** — `systemd --user` timer + service unit.

## Supported providers

| Provider | Session files | Built-in retention | What ai-log-clean does |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects/<encoded-cwd>/*.jsonl` | Yes (`cleanupPeriodDays`, default 30 days) | Defers to Claude Code. On `install` we'll ask whether to bump `cleanupPeriodDays` to match your chosen retention; we won't touch `settings.json` without a Y/N confirmation. |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | No ([openai/codex#6015](https://github.com/openai/codex/issues/6015)) | Archive (or `--delete`) by mtime. Empty date directories are left in place (tiny; reclaimed when Codex writes a new day). |
| GitHub Copilot CLI | `~/.copilot/logs/process-*.log`, `~/.copilot/session-state/<uuid>/` | No | Per-file for logs, per-session-directory for `session-state/`. |
| Cursor Agent | `~/.cursor/chats/<hash>/<uuid>/` | No | Per-session-directory (two-level nesting). Empty parent hash directories are left in place. |
| opencode | `$XDG_DATA_HOME/opencode/log/*.log`, `.../storage/session_diff/*.json` | No | Per-file. XDG path is resolved per OS (`~/.local/share/`, `~/Library/Application Support/`, `%APPDATA%`). |
| Grok | `~/.grok/sessions/<encoded>/<uuid>/` | No | Per-session-directory. `~/.grok/logs/unified.jsonl` is **excluded** because it is append-only — pruning it mid-stream would corrupt the journal. |
| Antigravity CLI (`agy`) | `~/.gemini/antigravity-cli/brain/<id>/`, `.../conversations/<id>.db*`, `.../log/cli-*.log` | No | Per-session-directory for `brain/<id>/`; SQLite triple (`.db` / `.db-shm` / `.db-wal`) archived as one group by max mtime; CLI logs per-file. `bin/`, `builtin/`, `cache/`, `knowledge/`, `settings.json`, `history.jsonl` are left alone. The old `gemini` CLI was discontinued on 2026-06-18 and is **not** handled — Antigravity is its successor and reuses `~/.gemini/`. |
| many-ai-cli | `~/.many-ai-cli/subscriptions/<vendor>/<profile>/` (`claude/.../projects/<encoded-cwd>/*.jsonl`, `codex/.../sessions/YYYY/MM/DD/rollout-*.jsonl`, `grok/.../sessions/<encoded>/<uuid>/`) | No | many-ai-cli runs each vendor CLI against a per-profile HOME, so each profile mirrors that vendor's own layout. Matching rules stay in step with the native provider of the same vendor, per profile. Only transcript paths are in scope — the profile root also holds live config, workbench sources, `history.jsonl` and session indexes, which are left alone. Vendors without a native provider are skipped rather than guessed at. |

You can disable any provider or set per-provider retention in `~/.ai-log-clean/config.toml` (`npx -y github:ishizakahiroshi/ai-log-clean init` writes a template).

## Safety model

This tool deletes files for a living, so the default is conservative.

- **Default is archive-only.** Files past their retention are moved into `~/.ai-log-clean/quarantine/<YYYY-MM-DD>/` (directory layout preserved, no compression). A batch expires 30 full days after the end of the local day it was archived. Cleanup removes expired batches at the start of each non-dry-run. `quarantine prune` operates on entire dates and rejects `--provider`.
- **Copilot restore.** New batches keep logs and session folders separate under `copilot.logs` and `copilot.session-state`. Restore both with `--provider copilot`. In old batches, a nested `process-*.log` may belong to either folder. If you see `ambiguous-copilot-root`, the file is still in quarantine. Copy it to its original folder before the batch expires.
- **Undo via quarantine.** `quarantine list` shows each batch's remaining retention; `quarantine prune --dry-run` previews expired-batch cleanup. `quarantine restore <YYYY-MM-DD>` skips existing destinations unless explicit `--force` is given. Prefer `restore --dry-run` first.
- **Restored logs stay for 30 days.** They keep their old dates, so the cleanup (also with `--delete` or `budget_bytes`) leaves everything that `quarantine restore` put back alone for 30 days; after that it is treated like any other log. A session made of several files is kept whole. `--dry-run`, `status` and `doctor` show how many restored logs are kept. The original locations and the time of the restore are stored in `~/.ai-log-clean/restored/` and removed after 30 days. If that list cannot be read or written, the cleanup and the restore go on and say so: the logs may then be cleaned again. A job pinned with `--ref` to a commit older than this feature does not know the list: re-run `install` to move the pin.
- **Real deletion requires `--delete`.** Pass it on the CLI, or set `defaults.delete = true` in `config.toml`.
- **`--dry-run` prints the plan** without touching anything.
- **`--max-deletes N`** caps a single run at N file or directory removals — a runaway bug can only damage a bounded number of items. It applies to runs where you pass it; the scheduled job from `install` runs without a cap. Files that must stay together (an Antigravity `.db` / `.db-shm` / `.db-wal` triple) count as one batch: if the whole batch does not fit in what is left of N, it waits for a later run instead of being split. The same goes for `budget_bytes`: a batch is selected whole or not at all.
- **Provider isolation.** A failure cleaning one provider does not stop the others; the run reports per-provider success / failure and exit code reflects the worst case.
- **Automation output.** `list`, `status`, and `run` accept `--json`; `run --json` emits one JSON object on stdout and sends progress to stderr.

## Configuration

`~/.ai-log-clean/config.toml`:

```toml
[defaults]
retention_days = 60
delete         = false   # archive by default; set true (or pass --delete) to remove
# budget_bytes = "2GB"   # optional capacity limit, see below

[providers.claude_code]
enabled = false          # defer to Claude Code's own cleanupPeriodDays

[providers.codex]
enabled        = true
retention_days = 90      # keep codex sessions longer

[providers.copilot]
enabled = true

[providers.cursor_agent]
enabled        = true
retention_days = 30

[providers.opencode]
enabled = true

[providers.grok]
enabled       = true
exclude_files = ["logs/unified.jsonl"]

[providers.antigravity]
enabled = true

[providers.many_ai_cli]
enabled = true
```

`npx -y github:ishizakahiroshi/ai-log-clean init` writes this template to `~/.ai-log-clean/config.toml`.

`budget_bytes` (or `run --budget SIZE`) limits the total size of the enabled providers' logs. When they are still over the limit after the retention pass, the oldest remaining sessions are archived as well until they fit, even if they are newer than `retention_days`. Units are `KB`, `MB` and `GB`. Archived files stay on disk in quarantine for 30 days, so the space is freed only after that (or at once with `--delete`). Logs that `quarantine restore` put back are not selected for 30 days and do not count toward the limit, so they do not push newer sessions out.

`run` and `doctor` name sections and keys in `config.toml` that have no effect, such as a misspelled provider name.

`install --retention-days N` pins N into the scheduled job, which then overrides `[defaults] retention_days` on every run. Without `--retention-days`, the daily job reads `config.toml` each time. `doctor` shows a `Job` line when the registered job pins a value; re-run `install` without the flag to follow `config.toml` again.

## Distribution model

`ai-log-clean` is **not published to npm**. Both `npx` and `bunx` accept GitHub specs (`github:owner/repo`), so installation is a single command that doesn't leave anything globally on your machine. `main` is the only release channel — push = ship.

**Recommended runner: `npx -y`.** npx hits the GitHub HEAD on every run, so a `git push` to `main` reaches users on their next invocation. bunx caches GitHub specs aggressively — bun users may keep running an older commit until the cache is cleared.

Force-refresh, or run one command from a specific commit:

```sh
# Force bunx to refetch on next run (PowerShell)
Remove-Item -Recurse -Force "$env:TEMP\bunx-*ai-log-clean*"

# Force bunx to refetch on next run (bash / zsh)
rm -rf "${TMPDIR:-/tmp}"/bunx-*ai-log-clean*

# Run a single command from a specific commit (works with both npx and bunx)
npx -y 'github:ishizakahiroshi/ai-log-clean#<commit-sha>' --dry-run
bunx 'github:ishizakahiroshi/ai-log-clean#<commit-sha>' --dry-run
```

A commit in the spec only pins the command you type. By default the scheduled job that `install` registers runs `npx -y github:ishizakahiroshi/ai-log-clean run`, so every daily run uses the `main` HEAD of that day — even when `install` itself was run from a pinned commit.

To pin the scheduled job as well, pass `--ref` with a commit id (7-40 hex digits; branch and tag names are refused):

```sh
npx -y github:ishizakahiroshi/ai-log-clean install --ref <commit-sha>
```

The job then runs `github:ishizakahiroshi/ai-log-clean#<commit-sha>` every day. A bad commit pushed to `main` later does not reach that job, and neither do fixes: re-run `install --ref <newer-commit-sha>` to move the pin, or `install` without `--ref` to follow `main` again.

Trade-off: without `--ref`, a bad commit on `main` ships immediately, including to scheduled jobs. The default is archive-only, so a buggy run moves files into quarantine, where they stay restorable for 30 days. The scheduled job does not pass `--max-deletes`; that cap applies only to runs where you pass it yourself. Neither protects against malicious code — a compromised commit runs with your user's permissions.

## Sibling project

For orchestrating **multiple AI CLIs in parallel** (one approval dashboard, shared web UI), see [many-ai-cli](https://github.com/ishizakahiroshi/many-ai-cli). `ai-log-clean` is intentionally independent — single-CLI users benefit just as much.

## License

[MIT](./LICENSE) © ishizakahiroshi

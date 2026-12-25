# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
but this project does **not** follow Semantic Versioning. Distribution is
exclusively via `bunx`/`npx` against the GitHub default branch — there are no
versioned releases. Each commit on `main` is effectively the latest. This
changelog therefore tracks dated, human-readable changes rather than semantic
versions.

## [Unreleased]

### Added
- Full OS schedulers (user-scope, no admin): Windows Task Scheduler +
  `run-hidden.vbs`/`run.ps1`, macOS LaunchAgent, Linux systemd `--user` timer.
  Scheduled jobs always invoke `npx -y github:ishizakahiroshi/ai-log-clean run ...`.
- `status` / `disable` / `enable` / `uninstall` wired to the real OS backends.
- `install` prompts to bump Claude Code `cleanupPeriodDays` when shorter than
  retention (`--yes` auto-applies; non-TTY prints a hint).
- Zero-dependency TOML subset loader for `~/.ai-log-clean/config.toml`.
- Antigravity CLI (`agy`) provider (`~/.gemini/antigravity-cli/`).
- many-ai-cli provider (`~/.many-ai-cli/subscriptions/<vendor>/<profile>/`).
  Covers the claude / codex / grok profile HOMEs that many-ai-cli creates,
  reusing each vendor's native matching rules. Enabled by default because
  many-ai-cli has no retention setting of its own; profile roots (config,
  workbench sources, `history.jsonl`, session indexes) are never enumerated.
- Unit tests for config, quarantine safety, CLI routing, scheduler builders,
  Claude settings merge (Node built-in `node:test`).
- `install --ref <commit>` pins the scheduled job to one commit
  (`github:...#<commit>`, 7-40 hex digits only). Without it the job keeps
  running the `main` HEAD of each day. A pinned job gets no fixes until
  `install` is re-run.

### Changed
- Logs put back by `quarantine restore` are left alone by the cleanup for 30
  days. They keep their old dates, so the next run used to archive them again.
  This also holds with `--delete`, and under `budget_bytes` / `--budget`, where
  they neither are selected nor count toward the limit. Sessions made of
  several files are kept whole. `run` (including `--dry-run`), `status` and
  `doctor` show how many restored logs are kept (`kept_restored` in
  `run --json`, `restored` in `status --json`). The list is stored in
  `~/.ai-log-clean/restored/`, expires by itself and is removed by
  `uninstall --purge`; if it cannot be read or written, the cleanup and the
  restore go on and say so. A job pinned with `install --ref` to an older
  commit does not know the list until `install` is re-run.
- Node.js 22 or later is now required (`engines.node` is `>=22`; Node.js 20
  reached end of life in April 2026). CI runs the unit tests on Node.js 22 and
  24 on Linux, macOS and Windows, `doctor` flags Node.js older than 22, and the
  README states the requirement.
- Recommended runner documented as `npx -y` (bunx GitHub cache is sticky).
- README archive wording matches implementation (no zip compression; empty
  parent dirs are left in place).

### Fixed
- Archive and `--delete` no longer follow a symlink / junction below a
  provider's session directory. A provider directory that is itself a link
  (for example moved to another drive) is still cleaned, and `quarantine
  restore` now puts such entries back instead of refusing them. Restore
  failures are reported by kind.
- `run`, `install`, `uninstall` and `quarantine` reject unknown flags and
  values on on/off flags with exit 2: `--delete=false` no longer turns
  delete mode on, and a typo such as `--dryrun` no longer runs a real pass.
- `install` no longer bakes `--retention-days 60` into the scheduled job when
  the flag is not given, so `[defaults] retention_days` in `config.toml`
  takes effect. Jobs registered by an older `install` keep the pinned value
  until `install` is re-run; `doctor` shows a `Job` line for them.
- Antigravity's SQLite files (`.db` / `.db-shm` / `.db-wal`) are now kept
  together under `budget_bytes` / `--budget` and `--max-deletes`: the group
  is judged by its newest file and moved whole or left for a later run,
  instead of the `.db` being moved on its own.
- `package.json` no longer has a `prepare` script, so fetching the package
  with `npx -y github:...` (including every scheduled run) no longer installs
  devDependencies and runs husky. Developers run `npm run hooks` once after
  cloning to set up the pre-commit hook.
- README: a commit pinned in the `npx` spec applies only to that command; the
  scheduled job always runs the `main` HEAD and does not pass
  `--max-deletes`. The pinned `install` example and the safety trade-off
  text now say so.
- Linux: `disable` now disables the systemd timer instead of only stopping
  it, so the daily run no longer comes back after the next login or reboot,
  and `status` / `doctor` show `enabled` only when the timer is set to come
  back after login, not merely because it is running. If you ran `disable`
  with an earlier version, run `disable` once more.
- Windows: `run.ps1` is written as UTF-8 with a BOM, so Windows PowerShell
  5.1 no longer garbles an `npx` path that contains non-ASCII characters (for
  example a non-ASCII user name). Re-run `install` to rewrite an existing
  `run.ps1`.
- Windows: `uninstall` no longer reports success when `schtasks /Delete`
  fails while the task is still registered (for example access denied),
  including a task this session cannot see because it was registered from an
  elevated prompt.
- `quarantine restore` only accepts provider directory names that are real
  providers and restore roots that are absolute paths. Other directories under
  a quarantine date are counted as failed instead of being restored relative
  to the current directory or stopping the rest of the restore.
- Windows and Linux: `doctor` (Last exit) and `status` (Result) report a
  scheduled job that failed before the cleanup ran (for example the `npx`
  fetch failed) when the scheduler's last start is newer than
  `last-run.json`, instead of repeating the earlier successful run. macOS is
  unchanged: launchd does not report when the job last started.
- `list` judges `! heavy` (and the JSON `heavy`) against each provider's own
  `retention_days`, matching the `ret=` shown on the same row.
- `run --retention-days` / `--max-deletes` and `install --retention-days`
  accept whole numbers only. A value such as `7.5`, `7days` or `1e3` used to
  be cut down to its leading digits (7, 7, 1) and the pass ran with that
  number; it now stops with exit 2 and names the value before any log is
  touched. Values too large to hold exactly are rejected the same way.
- macOS and Linux: commands started through `npx` / `bunx` run again. Those
  runners start the CLI through a symlink in `node_modules/.bin`, which the
  entry-point check did not recognize, so every command (including the
  scheduled job) printed nothing, cleaned nothing and exited 0.
- `ai-log-clean --dry-run` (no subcommand) reports an invalid `config.toml` as
  one line like `run` does, instead of a stack trace, and an unknown
  subcommand is named in the error.
- The scheduled job finds `node` when it is not on the system-wide `PATH`
  (Homebrew, nvm, fnm, Volta and similar): `install` now writes the `node` and
  `npx` directories into the job. launchd and systemd do not read the shell
  profile, so such a job used to stop with `node` not found every day. With
  Homebrew the job also keeps working after `brew upgrade` removes the old
  Node.js version directory. Re-run `install` to update an existing job.
- macOS: `disable` stops the job right away. It used to only mark the job so
  that it would not load at the next login; until then the daily run still
  fired and `status` / `doctor` kept saying `enabled`. `enable` loads the job
  back without a new login. If you ran `disable` with an earlier version, run
  `disable` once more.
- Linux: `status` shows the Next / Last times when the system time zone is one
  JavaScript cannot parse by name (JST, CET and most others). They were blank,
  and a scheduled job that failed before the cleanup went unreported.
- Linux without systemd: `install` says so and suggests cron, instead of
  `spawn systemctl ENOENT`, and leaves no unit files behind.
- Windows: `status` and `doctor` no longer depend on the Windows display
  language and region. On a Japanese date format, for example, Next / Last
  were blank, a disabled job could be shown as `enabled`, and a scheduled job
  that failed before the cleanup went unreported.
- Windows: `disable` / `enable` without a registered job say to run `install`
  first instead of repeating a possibly unreadable `schtasks` message.
- `status` (Result) and `doctor` (Last exit) also say that the scheduled job
  failed before the cleanup when no run has ever finished, for example when
  the job has been failing since `install`.
- Archiving to a quarantine on another drive: when the copy fails (disk full,
  for example) the partial copy is removed, so it can no longer be restored in
  place of the full log, and a log file that is still open no longer leaves
  another copy in quarantine every day. Modification times are kept.
- Archiving to a quarantine on another drive: two runs at the same time no
  longer remove each other's copy of a log.
- Archiving to a quarantine on another drive: when the run is stopped in the
  middle of a copy (shutdown, for example), `quarantine list` and `restore` no
  longer show or restore the partial copy. The full log is still in its place,
  and the partial copy is removed with its batch after 30 days.
- `disable`, `enable`, `init`, `doctor`, `status` and `list` reject unknown
  flags with exit 2 as well: `disable --dry-run` used to pause the job for
  real. `quarantine restore` / `prune` reject extra arguments instead of
  ignoring a second date.
- `uninstall --purge` exits 1 and says that the daily job may still be
  registered when it could not be removed; it used to exit 0. On Windows it
  also removes the scripts that `install` put in `%LOCALAPPDATA%\ai-log-clean`.
- `quarantine restore` says when there is no batch for the given date, and
  after a restore how long the logs are kept and how to keep them longer.
- `run --dry-run --max-deletes N` reports `capped` when all providers together
  exceed N, like the real run; it used to compare each provider on its own.
- `run` and `doctor` name the sections and keys in `config.toml` that have no
  effect. A misspelled `[providers.cursor-agent]`, for example, left that
  provider enabled without a hint.

### Added (earlier scaffolding)
- Initial project scaffolding (CLAUDE.md, AGENTS.md, LICENSE, README, package.json, src/ skeleton).
- secrets-scan layer 2/3 wiring (husky pre-commit + GitHub Actions backstop).
- Per-provider cleanup for Claude Code, Codex CLI, GitHub Copilot CLI,
  Cursor Agent, opencode, and Grok.


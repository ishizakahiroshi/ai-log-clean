/**
 * `install` subcommand: register a daily user-scope scheduled job.
 *
 * Defaults: --at 12:00, archive-only (no --delete). --retention-days has no
 * default: without it the job pins nothing and each daily run uses
 * config.toml ([defaults] retention_days, 60 when unset).
 * --ref <commit> (7-40 hex digits) pins the job to that commit; without it the
 * job runs the `main` HEAD of each day.
 * Idempotency: re-running `install` always replaces any existing registration
 * without prompting.
 *
 * For Claude Code, prompts to bump ~/.claude/settings.json `cleanupPeriodDays`
 * if it is shorter than the chosen retention (unless --yes).
 */

import { parseArgs } from "node:util";
import { loadConfig, effectiveRetentionDays } from "../config.mjs";
import { currentScheduler } from "../scheduler/index.mjs";
import { normalizeRef } from "../scheduler/common.mjs";
import { maybeBumpCleanupPeriodDays } from "../providers/claude-code-settings.mjs";
import { parseCliInteger } from "../utils/cli-integer.mjs";

/**
 * Strict parse of `install` options. Throws on an unknown flag and on a value
 * attached to a boolean flag (`--delete=false` must not register a daily
 * `--delete` job).
 *
 * @param {string[]} argv
 */
export function parseInstallArgs(argv) {
  return parseArgs({
    args: argv,
    options: {
      at: { type: "string", default: "12:00" },
      "retention-days": { type: "string" },
      ref: { type: "string" },
      yes: { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
}

export async function run(argv) {
  let values;
  try {
    ({ values } = parseInstallArgs(argv));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\nSee 'ai-log-clean --help' for usage.\n`,
    );
    return 2;
  }

  const at = String(values.at);
  if (!isValidAt(at)) {
    process.stderr.write(`--at must be HH:MM in 24h clock (got ${JSON.stringify(at)})\n`);
    return 2;
  }
  let ref;
  try {
    ref = normalizeRef(values.ref);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  let cfg = null;
  let cfgError = null;
  try {
    cfg = await loadConfig();
  } catch (err) {
    cfgError = err;
  }

  let plan;
  try {
    plan = planInstallRetention({ flag: values["retention-days"], cfg });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const { jobRetentionDays, claudeRetentionDays } = plan;
  if (cfgError) {
    process.stderr.write(
      `config.toml: ${cfgError instanceof Error ? cfgError.message : String(cfgError)}\n`,
    );
  }

  // Claude Code settings bump (before scheduler so a declined/failed bump
  // still leaves a consistent message order; scheduler is the heavier step).
  // Without a readable retention (bad config.toml and no flag) there is
  // nothing to compare against, so the bump check is skipped.
  try {
    if (claudeRetentionDays === null) throw new Error("retention unknown (config.toml unreadable)");
    const bump = await maybeBumpCleanupPeriodDays({
      retentionDays: claudeRetentionDays,
      yes: Boolean(values.yes),
    });
    if (bump.action === "updated") {
      process.stdout.write(
        `claude: cleanupPeriodDays ${bump.from} → ${bump.to} (wrote ~/.claude/settings.json)\n`,
      );
    } else if (bump.action === "declined") {
      process.stdout.write(
        `claude: left cleanupPeriodDays=${bump.from} (declined bump to ${bump.to})\n`,
      );
    } else if (bump.reason === "non-interactive-without-yes") {
      process.stdout.write(
        `claude: cleanupPeriodDays=${bump.from} is shorter than retention=${claudeRetentionDays}; re-run with --yes to bump, or edit ~/.claude/settings.json\n`,
      );
    }
    // already-sufficient / no-settings-file: silent
  } catch (err) {
    process.stderr.write(
      `claude: could not update settings.json — ${err instanceof Error ? err.message : String(err)}\n`,
    );
    // Non-fatal: continue to scheduler install
  }

  const scheduler = currentScheduler();
  await scheduler.install({
    at: normalizeAt(at),
    retentionDays: jobRetentionDays,
    delete: Boolean(values.delete),
    ref,
    interactive: !values.yes,
  });

  process.stdout.write(
    formatInstallSuccess({
      at: normalizeAt(at),
      retentionDays: jobRetentionDays ?? cfg?.defaults?.retentionDays ?? null,
      retentionFromConfig: jobRetentionDays === undefined,
      deleteMode: Boolean(values.delete),
      ref,
    }),
  );
  return 0;
}

/**
 * Decide what install bakes into the job and what Claude Code's
 * cleanupPeriodDays is compared against.
 *
 *  - `--retention-days N` given → the job pins N (and Claude is compared to N).
 *  - not given → the job pins nothing, so every daily run reads
 *    config.toml; Claude is compared to the claude_code retention the run
 *    will actually use (provider override, else [defaults]).
 *
 * @param {{ flag: string | undefined, cfg: object | null }} opts
 * @returns {{ jobRetentionDays: number | undefined, claudeRetentionDays: number | null }}
 */
export function planInstallRetention({ flag, cfg }) {
  if (flag !== undefined) {
    const s = String(flag).trim();
    const n = parseCliInteger(s, { min: 1 });
    if (n === null) {
      throw new Error(`--retention-days must be a positive integer (got ${JSON.stringify(s)})`);
    }
    return { jobRetentionDays: n, claudeRetentionDays: n };
  }
  return {
    jobRetentionDays: undefined,
    claudeRetentionDays: cfg ? effectiveRetentionDays(cfg, "claude_code") : null,
  };
}

/**
 * Success-only install guide (P4). Not printed on validation or scheduler failure.
 *
 * @param {{ at: string, retentionDays: number | null, retentionFromConfig?: boolean, deleteMode?: boolean, ref?: string }} opts
 * @returns {string}
 */
export function formatInstallSuccess({ at, retentionDays, retentionFromConfig = false, deleteMode = false, ref }) {
  const mode = deleteMode ? "delete" : "archive (not delete)";
  const run = "npx -y github:ishizakahiroshi/ai-log-clean";
  let retention;
  if (!retentionFromConfig) retention = `retention ${retentionDays}d`;
  else if (retentionDays == null) retention = "retention from config.toml";
  else retention = `retention ${retentionDays}d (config.toml)`;
  const version = ref
    ? [`Version  pinned to ${ref} (fixes on main do not reach the job until you re-run install)`]
    : [];
  return [
    `Installed  daily at ${at} · ${retention} · ${mode}`,
    ...version,
    ``,
    `  status   ${run} status`,
    `  try now  ${run} --dry-run`,
    `  pause    ${run} disable`,
    ``,
    `Config  ~/.ai-log-clean/config.toml`,
    `Safe    no admin · user-scope task · default = archive only`,
    ``,
  ].join("\n");
}

/** Accept "H:MM" or "HH:MM" with hour 0-23 and minute 0-59. */
export function isValidAt(at) {
  const m = String(at).match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const hh = Number.parseInt(m[1], 10);
  const mm = Number.parseInt(m[2], 10);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

/** Canonical "HH:MM" form for scheduler registration. */
export function normalizeAt(at) {
  const m = String(at).match(/^(\d{1,2}):(\d{2})$/);
  const hh = Number.parseInt(m[1], 10);
  const mm = Number.parseInt(m[2], 10);
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

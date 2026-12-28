/**
 * `quarantine` subcommand: list archived batches and restore them.
 *
 * Layout (written by moveToQuarantine):
 *   ~/.ai-log-clean/quarantine/<YYYY-MM-DD>/<provider>/<rel under sourceRoot>
 *
 * restore moves files back to each provider's source root. Absolute original
 * paths are not stored; destination is join(providerSourceRoot, rel).
 * Collisions are skipped unless restore is explicitly given --force.
 * What is put back is recorded (utils/restored.mjs), so that `run` leaves it
 * alone for 30 days.
 */

import { parseArgs } from "node:util";
import { readdir, stat, lstat, mkdir, mkdtemp, rename, rm, rmdir, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, dirname, basename, isAbsolute } from "node:path";

import { QUARANTINE_DIR, PROVIDERS } from "../config.mjs";
import {
  PARTIAL_PREFIX,
  linkOrRename,
  walkFiles,
  formatSize,
  assertNoLinksBelowRoot,
  assertRealpathInside,
  PathBoundaryError,
} from "../utils/fs.mjs";
import {
  COPILOT_LOGS,
  COPILOT_SESSIONS,
  archiveProvider,
  isQuarantineDate,
  pruneQuarantine,
  quarantineExpiresInDays,
} from "../utils/quarantine.mjs";
import { formatLocalDateTime } from "../utils/output.mjs";
import { RESTORED_KEEP_DAYS, createRestoredRecorder } from "../utils/restored.mjs";

import * as claudeCode from "../providers/claude-code.mjs";
import * as codex from "../providers/codex.mjs";
import * as copilot from "../providers/copilot.mjs";
import * as cursorAgent from "../providers/cursor-agent.mjs";
import * as opencode from "../providers/opencode.mjs";
import * as grok from "../providers/grok.mjs";
import * as antigravity from "../providers/antigravity.mjs";
import * as manyAiCli from "../providers/many-ai-cli.mjs";

const USAGE = `\
Usage:
  ai-log-clean quarantine [list]
  ai-log-clean quarantine prune [--dry-run]
  ai-log-clean quarantine restore <YYYY-MM-DD> [--provider NAME] [--dry-run] [--force]
`;

/** How to keep restored logs beyond the 30 days. */
const KEEP_LONGER =
  "raise retention_days in ~/.ai-log-clean/config.toml. " +
  "If the job was installed with --retention-days, that number overrides [defaults]: " +
  "also re-run install without it.";

/**
 * Default map of provider → source root (string) or resolver (rel → string).
 * Multi-root providers (copilot, opencode) disambiguate from the relative
 * path stored under the quarantine provider dir.
 *
 * @returns {Record<string, string | ((rel: string) => string)>}
 */
export function defaultProviderRoots() {
  return {
    claude_code: claudeCode.sessionsDir(),
    codex: codex.sessionsDir(),
    cursor_agent: cursorAgent.chatsDir(),
    grok: grok.sessionsDir(),
    antigravity: antigravity.rootDir(),
    many_ai_cli: manyAiCli.sessionsDir(),
    [COPILOT_LOGS]: copilot.logsDir(),
    [COPILOT_SESSIONS]: copilot.sessionStateDir(),
    // Legacy batches did not record the root. Never infer it from folders
    // that may have been created or removed since the files were archived.
    copilot: (rel) => {
      const path = String(rel).replace(/\\/g, "/");
      if (/^process-.*\.log$/i.test(basename(path))) {
        if (path.includes("/")) {
          throw restoreRootError("legacy Copilot log has no recorded root", "ambiguous-copilot-root");
        }
        return copilot.logsDir();
      }
      return copilot.sessionStateDir();
    },
    // opencode: .json under session_diff; .log (and other) under log/
    opencode: (rel) => {
      const norm = String(rel).replace(/\\/g, "/");
      if (norm.endsWith(".json")) return opencode.sessionDiffDir();
      return opencode.logDir();
    },
  };
}

/**
 * Resolve the source root for a quarantined relative path.
 *
 * @param {string} provider
 * @param {string} rel path relative to quarantine/<date>/<provider>/
 * @param {Record<string, string | ((rel: string) => string)>} [providerRoots]
 * @returns {string}
 */
export function resolveProviderSourceRoot(provider, rel, providerRoots = defaultProviderRoots()) {
  // Own keys only: a quarantine directory named after an Object.prototype
  // member (__proto__, toString, constructor, ...) is not a provider.
  const entry = Object.hasOwn(providerRoots, provider) ? providerRoots[provider] : undefined;
  if (entry == null) {
    throw restoreRootError(`unknown provider for restore: ${provider}`, "unknown-provider");
  }
  const root = typeof entry === "function" ? entry(rel) : entry;
  // A relative root would resolve against the current directory.
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw restoreRootError(`restore root for ${provider} is not an absolute path`, "relative-root");
  }
  return root;
}

/** Error carrying a short, path-free `reason` for the restore failure counts. */
function restoreRootError(message, reason) {
  const err = new Error(message);
  err.reason = reason;
  return err;
}

/**
 * Summarize one date batch under quarantine.
 *
 * @param {string} dateDir absolute path to quarantine/<YYYY-MM-DD>
 * @returns {Promise<{ date: string, items: number, bytes: number, providers: string[], expiresInDays: number }>}
 */
export async function summarizeDateBatch(dateDir) {
  const date = basename(dateDir);
  let items = 0;
  let bytes = 0;
  /** @type {string[]} */
  const providers = [];

  let entries;
  try {
    entries = await readdir(dateDir, { withFileTypes: true });
  } catch {
    return { date, items: 0, bytes: 0, providers: [], expiresInDays: 0 };
  }

  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(PARTIAL_PREFIX)) continue;
    const provider = archiveProvider(e.name);
    if (!providers.includes(provider)) providers.push(provider);
    const providerDir = join(dateDir, e.name);
    for await (const f of walkFiles(providerDir)) {
      items += 1;
      try {
        const s = await stat(f);
        bytes += s.size;
      } catch {
        // vanished between walk and stat
      }
    }
  }

  providers.sort();
  return { date, items, bytes, providers, expiresInDays: quarantineExpiresInDays(date) };
}

/**
 * List quarantine date batches (newest date first).
 *
 * @param {{ quarantineRoot?: string }} [opts]
 * @returns {Promise<Array<{ date: string, items: number, bytes: number, providers: string[], expiresInDays: number }>>}
 */
export async function listQuarantineBatches(opts = {}) {
  const quarantineRoot = opts.quarantineRoot ?? QUARANTINE_DIR;
  if (!existsSync(quarantineRoot)) return [];

  let entries;
  try {
    entries = await readdir(quarantineRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const dateDirs = entries
    .filter((e) => e.isDirectory() && isQuarantineDate(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();

  const batches = [];
  for (const date of dateDirs) {
    batches.push(await summarizeDateBatch(join(quarantineRoot, date)));
  }
  return batches;
}

/**
 * Format list rows for stdout.
 * @param {Array<{ date: string, items: number, bytes: number, providers: string[], expiresInDays: number }>} batches
 * @returns {string}
 */
export function formatQuarantineList(batches) {
  if (!batches || batches.length === 0) {
    return "No quarantine batches found.\n";
  }
  let out = "";
  for (const b of batches) {
    const items = String(b.items).padStart(5);
    const size = formatSize(b.bytes).padStart(8);
    const prov = b.providers.length > 0 ? b.providers.join(", ") : "—";
    out += `${b.date}  ${items} items  ${size}  expires in ${b.expiresInDays}d  ${prov}\n`;
  }
  return out;
}

/**
 * Move a single path from quarantine back to dest (EXDEV → copy+remove).
 * @param {string} source
 * @param {string} dest
 */
async function moveBack(source, dest, sourceRoot, force = false) {
  const parentBackup = await ensureDestinationParent(dirname(dest), force);
  try {
    // Parents may have been created just now: re-check right before writing.
    await assertNoLinksBelowRoot(dest, sourceRoot);
    await assertRealpathInside(dirname(dest), sourceRoot, { allowEqual: true });
    await moveBackPrepared(source, dest, sourceRoot, force);
  } catch (err) {
    if (parentBackup) await restoreParentBackup(parentBackup);
    throw err;
  }
  if (parentBackup) await rm(parentBackup.backupDir, { recursive: true, force: true });
}

async function moveBackPrepared(source, dest, sourceRoot, force) {
  try {
    if (!force) await installWithoutOverwrite(source, dest);
    // An interrupted restore may leave two names for the same file.
    // A plain rename would succeed without removing the quarantine name.
    else if ((await lstat(source)).nlink > 1) await installRestoredPath(source, dest, true);
    else await rename(source, dest);
  } catch (err) {
    if (err && /** @type {{ code?: string }} */ (err).code === "EXDEV") {
      // Copy to a private sibling first. A failed copy must neither leave a
      // partial destination nor destroy the destination of a forced restore.
      const stagingDir = await mkdtemp(join(dirname(dest), ".alc-restore-"));
      const staged = join(stagingDir, "payload");
      try {
        await cp(source, staged, {
          recursive: true,
          force: false,
          errorOnExist: true,
          preserveTimestamps: true,
        });
        await assertNoLinksBelowRoot(dest, sourceRoot);
        await installRestoredPath(staged, dest, force);
        await rm(source, { recursive: true, force: true });
      } finally {
        await rm(stagingDir, { recursive: true, force: true });
      }
    } else if (force && existsSync(dest) && (await lstat(dest)).isDirectory()) {
      // rename can replace files, but not a destination directory.
      await assertNoLinksBelowRoot(dest, sourceRoot);
      await installRestoredPath(source, dest, force);
    } else {
      throw err;
    }
  }
}

/** Restore walks regular files, so a hard link gives atomic no-clobber
 * placement on the destination volume. rename alone can overwrite a file
 * created after preflight. EXDEV is handled by staging on that volume. */
async function installWithoutOverwrite(source, dest) {
  if (!(await lstat(source)).isFile()) throw new Error("restore source is not a regular file");
  if (await linkOrRename(source, dest) === "linked") await rm(source, { force: true });
}

/** Keep an existing forced target available until replacement succeeds. */
async function installRestoredPath(source, dest, force) {
  if (!force) {
    await installWithoutOverwrite(source, dest);
    return;
  }
  if (!existsSync(dest)) {
    await rename(source, dest);
    return;
  }
  const backupDir = await mkdtemp(join(dirname(dest), ".alc-previous-"));
  const backup = join(backupDir, "payload");
  let cleanup = true;
  try {
    await rename(dest, backup);
    try {
      await rename(source, dest);
    } catch (err) {
      try {
        await rename(backup, dest);
      } catch {
        // A concurrent destination change can also block rollback. Preserve
        // the old content in the backup rather than deleting the only copy.
        cleanup = false;
      }
      throw err;
    }
  } finally {
    if (cleanup) await rm(backupDir, { recursive: true, force: true });
  }
}

/** Short, path-free label for a restore failure (shown as a count by kind). */
function failureReason(err) {
  if (err instanceof PathBoundaryError) return err.reason;
  if (err && typeof err.code === "string") return err.code;
  return "error";
}

/** Check parent collisions without creating directories during a dry run. */
async function checkDestinationParent(dir, force) {
  let current = dir;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!existsSync(current) || (await stat(current)).isDirectory()) return null;
  if (!force) throw new Error("destination parent is not a directory");
  return current;
}

async function ensureDestinationParent(dir, force) {
  const current = await checkDestinationParent(dir, force);
  let backup = null;
  if (current) {
    const backupDir = await mkdtemp(join(dirname(current), ".alc-parent-"));
    backup = { backupDir, payload: join(backupDir, "payload"), original: current, dir };
    try {
      await rename(current, backup.payload);
    } catch (err) {
      await rmdir(backupDir);
      throw err;
    }
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    if (backup) await restoreParentBackup(backup);
    throw err;
  }
  return backup;
}

/** Roll back only empty directories created in place of a parent file. If a
 * concurrent writer populated one, preserve the backup instead of deleting it. */
async function restoreParentBackup(backup) {
  let current = backup.dir;
  while (true) {
    try {
      await rmdir(current);
    } catch (err) {
      if (err?.code !== "ENOENT") return;
    }
    if (current === backup.original) break;
    current = dirname(current);
  }
  await rename(backup.payload, backup.original);
  await rmdir(backup.backupDir);
}

/**
 * Best-effort prune empty directories under `dir` (depth-first). Does not
 * remove `dir` itself when it still has content; may remove `dir` if empty.
 * @param {string} dir
 */
async function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      await pruneEmptyDirs(join(dir, e.name));
    }
  }
  try {
    entries = await readdir(dir);
    if (entries.length === 0) {
      await rmdir(dir);
    }
  } catch {
    // ignore — another process or non-empty
  }
}

/**
 * Restore one quarantine date batch.
 *
 * @param {{
 *   date: string,
 *   quarantineRoot?: string,
 *   provider?: string | null,
 *   dryRun?: boolean,
 *   force?: boolean,
 *   providerRoots?: Record<string, string | ((rel: string) => string)>,
 *   onRestore?: (dest: string) => Promise<void>,
 * }} opts `onRestore` is told about every file just before it is put back
 * @returns {Promise<{
 *   restored: number,
 *   skipped: number,
 *   failed: number,
 *   bytes: number,
 *   dryRun: boolean,
 * }>}
 */
export async function restoreFromQuarantine(opts) {
  const date = opts.date;
  const quarantineRoot = opts.quarantineRoot ?? QUARANTINE_DIR;
  const onlyProvider = opts.provider ?? null;
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const providerRoots = opts.providerRoots ?? defaultProviderRoots();

  if (!isQuarantineDate(date)) {
    throw new Error(`date must be YYYY-MM-DD (got ${JSON.stringify(date)})`);
  }

  const dateDir = join(quarantineRoot, date);
  if (!existsSync(dateDir)) {
    return { restored: 0, skipped: 0, failed: 0, bytes: 0, dryRun };
  }

  let entries;
  try {
    entries = await readdir(dateDir, { withFileTypes: true });
  } catch (err) {
    return { restored: 0, skipped: 0, failed: 1, bytes: 0, dryRun, reasons: { [failureReason(err)]: 1 } };
  }

  let restored = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;
  /** @type {Record<string, number>} */
  const reasons = {};
  const fail = (reason) => {
    failed += 1;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };

  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(PARTIAL_PREFIX)) continue;
    const provider = archiveProvider(e.name);
    if (onlyProvider && provider !== onlyProvider) continue;

    const providerDir = join(dateDir, e.name);
    const rootKey = Object.hasOwn(providerRoots, e.name) ? e.name : provider;
    const before = restored;
    for await (const source of walkFiles(providerDir, (err) => fail(failureReason(err)))) {
      const rel = relative(providerDir, source);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        fail("escape");
        continue;
      }

      let sourceRoot;
      try {
        sourceRoot = resolveProviderSourceRoot(rootKey, rel, providerRoots);
      } catch (err) {
        fail(typeof err?.reason === "string" ? err.reason : failureReason(err));
        continue;
      }

      const dest = join(sourceRoot, rel);
      // Refuse restore targets that escape the provider root (.. tricks)
      const destRel = relative(sourceRoot, dest);
      if (destRel.startsWith("..") || isAbsolute(destRel)) {
        fail("escape");
        continue;
      }

      // Links are refused only below the roots: the provider root (and the
      // quarantine root) may be a link the user set up, and archive moved
      // the entry out through that same link.
      try {
        await assertNoLinksBelowRoot(source, quarantineRoot);
        await assertNoLinksBelowRoot(dest, sourceRoot);
      } catch (err) {
        fail(failureReason(err));
        continue;
      }

      if (existsSync(dest) && !force) {
        skipped += 1;
        continue;
      }

      let size = 0;
      try {
        const s = await stat(source);
        size = s.size;
      } catch (err) {
        fail(failureReason(err));
        continue;
      }

      try {
        if (dryRun) {
          await checkDestinationParent(dirname(dest), force);
        } else {
          await opts.onRestore?.(dest);
          await moveBack(source, dest, sourceRoot, force);
        }
        restored += 1;
        bytes += size;
      } catch (err) {
        if (!force && err?.code === "EEXIST") skipped += 1;
        else fail(failureReason(err));
      }
    }
    if (!dryRun && restored > before) await pruneEmptyDirs(providerDir);
  }

  // Never walk unselected providers or unfinished copies during cleanup.
  if (!dryRun && restored > 0) await rmdir(dateDir).catch(() => {});

  return { restored, skipped, failed, bytes, dryRun, reasons };
}

/** " (linked-path 2, EACCES 1)" or "" when no reason was recorded. */
function formatFailureReasons(reasons) {
  const parts = Object.entries(reasons ?? {})
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, n]) => `${reason} ${n}`);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/**
 * @param {{ restored: number, skipped: number, failed: number, bytes: number, dryRun: boolean, reasons?: Record<string, number> }} r
 * @returns {string}
 */
export function formatRestoreReport(r) {
  const why = formatFailureReasons(r.reasons);
  if (r.dryRun) {
    return (
      `Would restore ${r.restored} file(s) (${formatSize(r.bytes)}), ` +
      `skip ${r.skipped} (destination exists), fail ${r.failed}${why}\n`
    );
  }
  return (
    `Restored ${r.restored} file(s) (${formatSize(r.bytes)}), ` +
    `skipped ${r.skipped} (destination exists), failed ${r.failed}${why}\n`
  );
}

export async function run(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        provider: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
      // strict: a typo such as `prune --dryrun` must not run a real prune.
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n${USAGE}`,
    );
    return 2;
  }

  const action = positionals[0] ?? "list";
  // `restore` takes one date; a second one would otherwise be dropped silently.
  const extra = positionals[action === "restore" ? 2 : 1];
  if (["list", "prune", "restore"].includes(action) && extra !== undefined) {
    process.stderr.write(`unexpected argument: ${JSON.stringify(extra)}\n${USAGE}`);
    return 2;
  }

  if (action === "list") {
    const batches = await listQuarantineBatches({ quarantineRoot: QUARANTINE_DIR });
    process.stdout.write(formatQuarantineList(batches));
    return 0;
  }

  if (action === "prune") {
    if (values.provider !== undefined) {
      process.stderr.write(`prune removes whole batches and does not accept --provider\n${USAGE}`);
      return 2;
    }
    const result = await pruneQuarantine({
      quarantineRoot: QUARANTINE_DIR,
      dryRun: Boolean(values["dry-run"]),
    });
    const verb = result.dryRun ? "Would prune" : "Pruned";
    process.stdout.write(`${verb} ${result.removed} expired quarantine batch(es), failed ${result.failed}\n`);
    return result.failed > 0 ? 1 : 0;
  }

  if (action === "restore") {
    const date = positionals[1];
    if (!date) {
      process.stderr.write(`restore requires <YYYY-MM-DD>\n${USAGE}`);
      return 2;
    }
    if (!isQuarantineDate(date)) {
      process.stderr.write(`date must be YYYY-MM-DD (got ${JSON.stringify(date)})\n`);
      return 2;
    }

    const onlyProvider = values.provider !== undefined ? String(values.provider) : null;
    if (onlyProvider !== null && !PROVIDERS.includes(onlyProvider)) {
      process.stderr.write(
        `--provider must be one of: ${PROVIDERS.join(", ")} (got ${JSON.stringify(onlyProvider)})\n`,
      );
      return 2;
    }

    if (!existsSync(join(QUARANTINE_DIR, date))) {
      process.stderr.write(
        `no quarantine batch for ${date}; 'ai-log-clean quarantine list' shows the dates that can be restored\n`,
      );
      return 1;
    }

    const dryRun = Boolean(values["dry-run"]);
    const recorder = createRestoredRecorder();
    let result;
    try {
      result = await restoreFromQuarantine({
        date,
        quarantineRoot: QUARANTINE_DIR,
        provider: onlyProvider,
        dryRun,
        force: Boolean(values.force),
        onRestore: recorder.add,
      });
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      await recorder.close();
    }

    process.stdout.write(formatRestoreReport(result));
    if (result.restored > 0 && recorder.recorded > 0) {
      const until = new Date(Date.now() + RESTORED_KEEP_DAYS * 24 * 60 * 60 * 1000);
      process.stdout.write(
        `Restored logs are not cleaned for ${RESTORED_KEEP_DAYS} days (until ${formatLocalDateTime(until)}). ` +
          "They keep their old dates, so after that they are cleaned like any other log. " +
          "A job pinned with install --ref to an older commit does not do this yet: re-run install. " +
          `To keep them longer, ${KEEP_LONGER}\n`,
      );
    }
    if (result.restored > 0 && recorder.error) {
      process.stderr.write(
        `could not record the restored logs (${failureReason(recorder.error)}), ` +
          "so the next run may clean them again. " +
          `To keep them, run 'ai-log-clean disable' or ${KEEP_LONGER}\n`,
      );
    }

    // Exit: ≥1 successful (or planned) restore → 0; none / all skip → 1
    if (result.restored >= 1) return 0;
    return 1;
  }

  process.stderr.write(`unknown quarantine action: ${JSON.stringify(action)}\n${USAGE}`);
  return 2;
}

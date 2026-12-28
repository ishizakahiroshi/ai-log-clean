/**
 * Filesystem helpers shared by the provider modules.
 *
 * Two scan shapes are common across providers:
 *   - "per file" — flat or nested files matching a pattern (codex rollouts,
 *     copilot logs, opencode logs, claude_code jsonls).
 *   - "per session dir" — a directory IS one session; we judge it by its
 *     latest-mtime descendant (cursor chats, grok sessions, copilot
 *     session-state). The whole directory archives or deletes as a unit.
 */

import {
  readdir, stat, lstat, realpath, mkdir, mkdtemp, rename, link, rm, cp, open,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative, dirname, isAbsolute, extname, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Directory in a quarantine batch, next to the provider directories, that
 * holds a copy which is not complete yet. One that a stopped run left behind
 * is not an archived entry: list and restore skip it, and it goes away with
 * its batch.
 */
export const PARTIAL_PREFIX = ".alc-partial-";

/**
 * Raised when a path would leave its provider root. `reason` is a short,
 * path-free label ("linked-path" / "escape") safe to print in scheduler logs.
 */
export class PathBoundaryError extends Error {
  /** @param {string} message @param {"linked-path" | "escape"} reason */
  constructor(message, reason) {
    super(message);
    this.name = "PathBoundaryError";
    this.reason = reason;
  }
}

/** True when `target` is lexically inside `base` (or equal, if allowed). */
function isInsideOrEqual(base, target, allowEqual) {
  const rel = relative(base, target);
  if (rel === "") return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Refuse a symbolic link / junction on any component strictly below `root`
 * on the way to `path` (`path` itself included). `root` and its ancestors
 * may be links: users relocate whole provider directories that way, and
 * archive and restore must agree on that. Missing components are fine
 * (restore creates them afterwards and re-checks before writing).
 *
 * @param {string} path
 * @param {string} root
 */
export async function assertNoLinksBelowRoot(path, root) {
  const base = resolve(root);
  let current = resolve(path);
  if (!isInsideOrEqual(base, current, false)) {
    throw new PathBoundaryError("path is not inside its provider root", "escape");
  }
  while (relative(base, current) !== "") {
    let info = null;
    try {
      info = await lstat(current);
    } catch (err) {
      if (!["ENOENT", "ENOTDIR"].includes(err?.code)) throw err;
    }
    if (info?.isSymbolicLink()) {
      throw new PathBoundaryError(
        "path contains a symbolic link or junction below its provider root",
        "linked-path",
      );
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new PathBoundaryError("path is not inside its provider root", "escape");
    }
    current = parent;
  }
}

/**
 * Resolve both paths and require `path` to stay inside `root` after every
 * link is followed. Both paths must exist.
 *
 * @param {string} path
 * @param {string} root
 * @param {{ allowEqual?: boolean }} [opts]
 */
export async function assertRealpathInside(path, root, opts = {}) {
  const [realBase, realTarget] = await Promise.all([realpath(root), realpath(path)]);
  if (!isInsideOrEqual(realBase, realTarget, Boolean(opts.allowEqual))) {
    throw new PathBoundaryError("path resolves outside its provider root", "escape");
  }
}

/**
 * Guard shared by archive and delete: no link below the provider root, and
 * the resolved source still lives inside the resolved root. A link swapped
 * in between this check and the following rename/rm is not covered.
 *
 * @param {string} source
 * @param {string} sourceRoot
 */
export async function assertWithinProviderRoot(source, sourceRoot) {
  await assertNoLinksBelowRoot(source, sourceRoot);
  await assertRealpathInside(source, sourceRoot);
}

/**
 * Walk a directory recursively and yield absolute file paths.
 * Skip unreadable subtrees, letting callers count failures when needed.
 */
export async function* walkFiles(dir, onError) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    onError?.(err);
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walkFiles(full, onError);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

/**
 * List direct subdirectories of `dir` at the requested depth.
 *  depth=1 → dir/<child>/
 *  depth=2 → dir/<group>/<child>/   (e.g. cursor chats/<hash>/<uuid>/)
 */
export async function listSessionDirs(dir, depth = 1) {
  if (!existsSync(dir)) return [];
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = join(dir, e.name);
    if (depth === 1) {
      out.push(full);
    } else {
      out.push(...(await listSessionDirs(full, depth - 1)));
    }
  }
  return out;
}

/**
 * Return total bytes + most-recent mtime of all files under `dir`.
 * Used to size a "session directory" candidate.
 */
export async function dirStats(dir) {
  let size = 0;
  let latest = 0;
  let oldest = Infinity;
  let complete = true;
  for await (const f of walkFiles(dir, () => { complete = false; })) {
    try {
      const s = await stat(f);
      size += s.size;
      if (s.mtimeMs > latest) latest = s.mtimeMs;
      if (s.mtimeMs < oldest) oldest = s.mtimeMs;
    } catch {
      complete = false;
    }
  }
  return {
    size,
    // A missed file may be the newest one. Never act on a partial scan.
    latest: complete && latest ? new Date(latest) : undefined,
    oldest: Number.isFinite(oldest) ? new Date(oldest) : undefined,
  };
}

/**
 * Stat one file and return {size, mtime}, or null if it can't be read.
 */
export async function safeStat(path) {
  try {
    const s = await stat(path);
    return { size: s.size, mtime: new Date(s.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * Move a path into the quarantine root, preserving the provider + relative
 * sub-path. e.g.
 *   archivePath = ~/.ai-log-clean/quarantine/2026-06-25/codex/2026/06/01/rollout-foo.jsonl
 *
 * Hardening:
 *   - Refuses a source that is not lexically inside sourceRoot (relative
 *     path starts with `..` or is absolute), so a provider bug cannot build
 *     a quarantine target outside the batch directory.
 *   - Refuses a source reached through a symlink / junction below
 *     sourceRoot, and one whose real path resolves outside the real
 *     sourceRoot (assertWithinProviderRoot). sourceRoot itself may be a
 *     link. A link swapped in after this check (TOCTOU) is not covered.
 *   - Falls back to copy+remove on EXDEV (cross-filesystem rename), which
 *     fires when ~/.ai-log-clean lives on a different volume than the
 *     provider's session directory (e.g. profile on D: with quarantine on C:).
 *     If the copy, or removing a source file afterwards, fails, the copy is
 *     dropped again and the source stays where it was. The copy is made in a
 *     directory of its own (PARTIAL_PREFIX) and gets the entry's name only
 *     when it is complete, so a run that is stopped halfway leaves nothing
 *     that looks like an archived entry, and no run drops the copy of another.
 *   - Avoids clobbering an existing quarantine target by appending `.2`,
 *     `.3`, ... — `fs.rename` cannot atomically replace an existing directory
 *     on either POSIX or Windows, and we'd rather keep the older copy than
 *     fail the whole run.
 */
export async function moveToQuarantine({ source, sourceRoot, provider, quarantineRoot, today }) {
  const rel = relative(sourceRoot, source);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    // Do not embed absolute paths: captured stderr (scheduler logs) must
    // not leak the user's home/session layout. Relative form is enough
    // to debug a provider bug.
    throw new Error(
      `refusing to quarantine: source is not inside sourceRoot (rel=${JSON.stringify(rel)})`,
    );
  }
  await assertWithinProviderRoot(source, sourceRoot);
  const baseTarget = join(quarantineRoot, today, provider, rel);
  const target = await pickFreeName(baseTarget);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await rename(source, target);
    return target;
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
  }
  return copyToQuarantine(source, baseTarget, join(quarantineRoot, today));
}

/** The cross-device part of moveToQuarantine: copy, then remove the source. */
async function copyToQuarantine(source, baseTarget, batchDir) {
  const isDirectory = (await lstat(source)).isDirectory();
  const partialDir = await mkdtemp(join(batchDir, PARTIAL_PREFIX));
  let target;
  try {
    const copy = join(partialDir, "payload");
    await cp(source, copy, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
    });
    target = await placeCopy(copy, baseTarget, isDirectory);
  } finally {
    await rm(partialDir, { recursive: true, force: true }).catch(() => {});
  }
  try {
    await rm(source, { recursive: true, force: true });
  } catch (rmErr) {
    // A file that cannot be removed (still open, for example) is intact,
    // so drop the copy: otherwise every daily run adds another one. A
    // directory may already be half removed; there the copy must stay.
    const left = await lstat(source).catch(() => null);
    if (left?.isFile()) await rm(target, { force: true }).catch(() => {});
    throw rmErr;
  }
  return target;
}

/** `name.ext`, then `name.2.ext`, `name.3.ext`, ... */
function* quarantineNames(basePath) {
  yield basePath;
  const ext = extname(basePath);
  const stem = ext ? basePath.slice(0, -ext.length) : basePath;
  for (let i = 2; i < 1000; i++) yield `${stem}.${i}${ext}`;
}

function namesTakenError(basePath) {
  return new Error(`quarantine target already exists and 998 fallback names are taken: ${basePath}`);
}

async function pickFreeName(basePath) {
  for (const candidate of quarantineNames(basePath)) {
    if (!existsSync(candidate)) return candidate;
  }
  throw namesTakenError(basePath);
}

/**
 * Give a complete copy the first free name, without replacing an entry that
 * another run puts there at the same time.
 */
async function placeCopy(copy, basePath, isDirectory) {
  for (const candidate of quarantineNames(basePath)) {
    if (existsSync(candidate)) continue;
    try {
      if (isDirectory) await renameDirectory(copy, candidate);
      else await linkOrRename(copy, candidate);
      return candidate;
    } catch (err) {
      if (!existsSync(candidate)) throw err;
    }
  }
  throw namesTakenError(basePath);
}

/** rename refuses a directory that has content. On Windows it also fails while
 * a virus scanner still holds a file that was just written: wait for that. */
async function renameDirectory(from, to) {
  for (let wait = 50; ; wait *= 2) {
    try {
      return await rename(from, to);
    } catch (err) {
      const held = ["EPERM", "EACCES", "EBUSY"].includes(err?.code);
      if (!held || wait > 1000 || existsSync(to)) throw err;
      await sleep(wait);
    }
  }
}

/** rename would replace an existing file; a hard link never does. */
export async function linkOrRename(from, to) {
  try {
    await link(from, to);
    return "linked";
  } catch (err) {
    if (err?.code === "EEXIST" || err?.code === "EXDEV") throw err;
    // No hard links on this volume (exFAT, for example): create the name,
    // which fails when it exists, and replace that empty file.
    await (await open(to, "wx", 0o600)).close();
    try {
      await rename(from, to);
      return "renamed";
    } catch (renameErr) {
      await rm(to, { force: true });
      throw renameErr;
    }
  }
}

/**
 * Remove a path (file or directory). Used for --delete mode and for
 * pruning expired quarantine entries.
 */
export async function removePath(path) {
  await rm(path, { recursive: true, force: true });
}

/**
 * --delete mode removal of a scan candidate: same provider-root guard as
 * moveToQuarantine, then remove in place.
 *
 * @param {{ source: string, sourceRoot: string }} opts
 */
export async function removeWithinRoot({ source, sourceRoot }) {
  await assertWithinProviderRoot(source, sourceRoot);
  await removePath(source);
}

/**
 * Format bytes as a human string.
 */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * YYYY-MM-DD in local time, for naming quarantine subdirectories.
 */
export function todayStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

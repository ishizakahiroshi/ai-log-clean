/**
 * Logs that `quarantine restore` put back. They keep their old dates, so the
 * next `run` would archive them again; it leaves them alone for
 * RESTORED_KEEP_DAYS instead.
 *
 * Each restore writes a list file of its own,
 *   ~/.ai-log-clean/restored/<epoch ms>-<8 hex digits>.jsonl
 * The name holds the time of the restore; every line is one JSON string, the
 * path a log was put back to. No file has two writers, so restores and runs
 * may overlap without a lock, and a damaged file affects only its own restore.
 *
 * Nothing here throws: without the list the cleanup goes on as if the logs had
 * not been restored, and the callers say so.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { RESTORED_DIR } from "../config.mjs";
import { groupCandidateUnits } from "./budget.mjs";

export const RESTORED_KEEP_DAYS = 30;
const KEEP_MS = RESTORED_KEEP_DAYS * 24 * 60 * 60 * 1000;
/** A list younger than this may be empty because its restore is about to write. */
const EMPTY_OK_MS = 60 * 1000;
const NAME_RE = /^(\d+)-[0-9a-f]{8}\.jsonl$/;
const SHOWN_DIR = "~/.ai-log-clean/restored";

/**
 * Recorder for one restore. A path is written just before its log is put
 * back, so whenever the restore is stopped, every log that is back has been
 * recorded; the path of a log that never came back has no effect. After the
 * first failure nothing more is written; `error` holds it.
 */
export function createRestoredRecorder({ dir = RESTORED_DIR, now = Date.now() } = {}) {
  let handle = null;
  const recorder = {
    recorded: 0,
    /** @type {any} */
    error: null,
    async add(path) {
      if (recorder.error) return;
      try {
        if (!handle) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          handle = await open(join(dir, `${now}-${randomUUID().slice(0, 8)}.jsonl`), "ax", 0o600);
        }
        await handle.appendFile(`${JSON.stringify(path)}\n`);
        recorder.recorded += 1;
      } catch (err) {
        recorder.error = err;
      }
    },
    async close() {
      await handle?.close().catch(() => {});
    },
  };
  return recorder;
}

/**
 * Paths restored less than RESTORED_KEEP_DAYS ago, and what could not be read.
 *
 * @param {{ dir?: string, now?: number, prune?: boolean }} [opts] `prune`
 *   removes the expired list files
 * @returns {Promise<{ paths: string[], problems: string[] }>}
 */
export async function readRestored({ dir = RESTORED_DIR, now = Date.now(), prune = false } = {}) {
  const paths = new Set();
  const problems = [];
  const cannotRead = (what, err) => {
    // Never there, or removed by another run in the meantime.
    if (err?.code !== "ENOENT") problems.push(`cannot read ${what} (${err?.code ?? "error"})`);
  };

  let names = [];
  try {
    names = await readdir(dir);
  } catch (err) {
    cannotRead(SHOWN_DIR, err);
  }
  for (const name of names.sort()) {
    const restoredAt = NAME_RE.exec(name)?.[1];
    if (restoredAt === undefined) continue;
    const age = now - Number(restoredAt);
    if (age >= KEEP_MS) {
      // An expired file has no effect; one that stays is tried again next time.
      if (prune) await rm(join(dir, name), { force: true }).catch(() => {});
      continue;
    }
    try {
      const { found, damaged } = parseList(await readFile(join(dir, name), "utf8"));
      for (const path of found) paths.add(path);
      const empty = found.length === 0 && age > EMPTY_OK_MS;
      if (damaged || empty) problems.push(`${SHOWN_DIR}/${name} is damaged`);
    } catch (err) {
      cannotRead(`${SHOWN_DIR}/${name}`, err);
    }
  }
  return { paths: [...paths], problems };
}

function parseList(text) {
  const found = [];
  let damaged = false;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let path = null;
    try {
      path = JSON.parse(line);
    } catch {
      // reported below
    }
    if (typeof path === "string") found.push(path);
    else damaged = true;
  }
  return { found, damaged };
}

/**
 * The scan candidates that a restore put back. A session is kept whole: a
 * directory when anything in it was restored, a group (the Antigravity SQLite
 * files) when any member was.
 *
 * @template {{ path: string, groupKey?: string }} C
 * @param {string} provider
 * @param {C[]} candidates
 * @param {string[]} paths from readRestored
 * @returns {Set<C>}
 */
export function findRestored(provider, candidates, paths) {
  const kept = new Set();
  if (paths.length === 0) return kept;

  // Every restored path and the directories above it.
  const known = new Set();
  for (const path of paths) {
    let current = pathKey(path);
    while (!known.has(current)) {
      known.add(current);
      current = dirname(current);
    }
  }
  const units = groupCandidateUnits(candidates.map((candidate) => ({ provider, candidate })));
  for (const unit of units) {
    if (!unit.some(({ candidate }) => known.has(pathKey(candidate.path)))) continue;
    for (const { candidate } of unit) kept.add(candidate);
  }
  return kept;
}

/** The home directory may be spelled in another case in the scheduled job. */
function pathKey(path) {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

/** `readRestored` as shown by `status` and `doctor`: logs deleted since then do not count. */
export async function restoredSummary() {
  const { paths, problems } = await readRestored();
  return { files: paths.filter((path) => existsSync(path)).length, problems };
}

/** One line for `status` and `doctor`, or null when there is nothing to say. */
export function formatRestoredSummary({ files = 0, problems = [] } = {}) {
  if (files === 0 && problems.length === 0) return null;
  return [
    `${files} files kept from cleanup for ${RESTORED_KEEP_DAYS} days after their restore`,
    ...problems,
  ].join("; ");
}

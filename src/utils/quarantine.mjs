import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { removePath } from "./fs.mjs";

export const QUARANTINE_RETENTION_DAYS = 30;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Copilot moves both single log files and entire sessions. Their relative
// names can coincide, so keep those origins separate even in the same batch.
export const COPILOT_LOGS = "copilot.logs";
export const COPILOT_SESSIONS = "copilot.session-state";

export function archiveFolder(provider, kind) {
  if (provider !== "copilot") return provider;
  return kind === "directory" ? COPILOT_SESSIONS : COPILOT_LOGS;
}

export function archiveProvider(folder) {
  return folder === COPILOT_LOGS || folder === COPILOT_SESSIONS ? "copilot" : folder;
}

export function isQuarantineDate(date) {
  if (!DATE_RE.test(date)) return false;
  // Date normalizes e.g. February 30 into March.
  const day = new Date(date);
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date;
}

export function quarantineExpiresInDays(date, now = new Date()) {
  if (!isQuarantineDate(date)) return 0;
  // The batch records no archive times. Even the last file of the local
  // day must have 30 full days to be restored.
  const end = new Date(`${date}T00:00:00`);
  end.setHours(24, 0, 0, 0);
  const days = Math.ceil((end.getTime() - now.getTime()) / DAY_MS) + QUARANTINE_RETENTION_DAYS;
  return Math.max(0, Math.min(QUARANTINE_RETENTION_DAYS, days));
}

export async function pruneQuarantine({ quarantineRoot, dryRun = false, now = new Date() }) {
  if (!existsSync(quarantineRoot)) return { removed: 0, failed: 0, dryRun };
  let entries;
  try {
    entries = await readdir(quarantineRoot, { withFileTypes: true });
  } catch {
    return { removed: 0, failed: 1, dryRun };
  }

  let removed = 0;
  let failed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isQuarantineDate(entry.name)) continue;
    if (quarantineExpiresInDays(entry.name, now) > 0) continue;
    try {
      if (!dryRun) await removePath(join(quarantineRoot, entry.name));
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  return { removed, failed, dryRun };
}

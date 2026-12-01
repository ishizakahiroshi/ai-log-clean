/**
 * Parse and select capacity-budget cleanup candidates.
 * Budget values use binary units to match formatSize (1 KB = 1024 bytes).
 */

const BYTE_UNITS = {
  B: 1,
  K: 1024,
  KB: 1024,
  M: 1024 ** 2,
  MB: 1024 ** 2,
  G: 1024 ** 3,
  GB: 1024 ** 3,
};

/** @param {string | number} input */
export function parseByteSize(input) {
  if (typeof input === "number") {
    if (Number.isSafeInteger(input) && input >= 0) return input;
    throw new Error("byte size must be a non-negative safe integer");
  }

  const match = String(input).trim().match(/^(\d+)\s*(B|K|KB|M|MB|G|GB)?$/i);
  if (!match) {
    throw new Error('byte size must be an integer or use B, KB, MB, or GB (for example "2GB")');
  }

  const amount = Number(match[1]);
  const unit = (match[2] || "B").toUpperCase();
  const bytes = amount * BYTE_UNITS[unit];
  if (!Number.isSafeInteger(bytes)) throw new Error("byte size is too large");
  return bytes;
}

/**
 * Group candidates that must move together. A candidate with a `groupKey`
 * (e.g. an Antigravity SQLite `.db` / `-wal` / `-shm` triple) joins every
 * other candidate of the same provider and groupKey; anything else is a
 * unit of one. Units keep the order of their first member.
 *
 * @template {{ path: string, groupKey?: string }} C
 * @param {Array<{ provider: string, candidate: C }>} entries
 * @returns {Array<Array<{ provider: string, candidate: C }>>}
 */
export function groupCandidateUnits(entries) {
  /** @type {Map<string, Array<{ provider: string, candidate: C }>>} */
  const units = new Map();
  for (const entry of entries) {
    const groupKey = entry.candidate.groupKey;
    const unitKey =
      typeof groupKey === "string" && groupKey !== ""
        ? `${entry.provider}\u0000group\u0000${groupKey}`
        : `${entry.provider}\u0000path\u0000${entry.candidate.path}`;
    let unit = units.get(unitKey);
    if (!unit) {
      unit = [];
      units.set(unitKey, unit);
    }
    unit.push(entry);
  }
  return [...units.values()];
}

/**
 * Keep retention candidates, then add the oldest remaining candidates until
 * the virtual post-cleanup total is within budget. Candidates that share a
 * `groupKey` are selected together: a retention-selected member pulls in the
 * rest of its group, and budget additions take a group whole (ordered by
 * its newest member) or not at all.
 *
 * @param {Array<{ provider: string, candidate: { path: string, size: number, lastWriteTime: Date, groupKey?: string } }>} allCandidates
 * @param {Set<string>} retentionKeys
 * @param {number | null | undefined} budgetBytes
 */
export function selectBudgetCandidates(allCandidates, retentionKeys, budgetBytes) {
  const units = groupCandidateUnits(allCandidates);
  const keysOf = (unit) => unit.map((entry) => budgetCandidateKey(entry.provider, entry.candidate));

  const selectedKeys = new Set(retentionKeys);
  for (const unit of units) {
    const keys = keysOf(unit);
    if (keys.some((key) => retentionKeys.has(key))) {
      for (const key of keys) selectedKeys.add(key);
    }
  }

  if (budgetBytes == null) {
    return { selectedKeys, addedKeys: new Set(), totalBytes: null, afterBytes: null };
  }

  const totalBytes = allCandidates.reduce((total, entry) => total + entry.candidate.size, 0);
  let afterBytes = totalBytes;
  for (const entry of allCandidates) {
    if (selectedKeys.has(budgetCandidateKey(entry.provider, entry.candidate))) afterBytes -= entry.candidate.size;
  }

  const unitTime = (unit) =>
    Math.max(...unit.map((entry) => entry.candidate.lastWriteTime.getTime()));
  const addedKeys = new Set();
  const remaining = units
    .filter((unit) => !keysOf(unit).some((key) => selectedKeys.has(key)))
    .map((unit) => ({ unit, time: unitTime(unit), sortKey: keysOf(unit)[0] }))
    .sort((a, b) => {
      const byAge = a.time - b.time;
      if (byAge !== 0) return byAge;
      return a.sortKey.localeCompare(b.sortKey);
    });

  for (const { unit } of remaining) {
    if (afterBytes <= budgetBytes) break;
    for (const entry of unit) {
      const key = budgetCandidateKey(entry.provider, entry.candidate);
      selectedKeys.add(key);
      addedKeys.add(key);
      afterBytes -= entry.candidate.size;
    }
  }

  return { selectedKeys, addedKeys, totalBytes, afterBytes };
}

export function budgetCandidateKey(provider, candidate) {
  return `${provider}\u0000${candidate.path}`;
}

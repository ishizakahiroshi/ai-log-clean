/**
 * `list` marks a provider "! heavy" when its oldest entry is past that
 * provider's own retention, the same value its ret= column shows, not the
 * [defaults] retention_days.
 * Run: node --test tests/list-row-retention.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { formatListRows, formatListJson } from "../src/commands/list.mjs";

const NOW = new Date("2026-07-10T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY);

const rows = [
  // provider retention longer than the default: 100 days old is not past 365
  { provider: "codex", enabled: true, detected: true, size: 10, oldest: daysAgo(100), newest: daysAgo(1), retentionDays: 365 },
  // provider retention shorter than the default: 45 days old is past 30
  { provider: "grok", enabled: true, detected: true, size: 10, oldest: daysAgo(45), newest: daysAgo(1), retentionDays: 30 },
  // no per-row value: falls back to the default passed in
  { provider: "opencode", enabled: true, detected: true, size: 10, oldest: daysAgo(70), newest: daysAgo(1) },
];

function heavyByProvider(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const name = line.split(/\s+/)[0];
    if (rows.some((r) => r.provider === name)) out[name] = line.includes("! heavy");
  }
  return out;
}

test("formatListRows: heavy uses each row's retention", () => {
  const text = formatListRows(rows, { pretty: false, retentionDays: 60, now: NOW });
  assert.deepEqual(heavyByProvider(text), { codex: false, grok: true, opencode: true });
});

test("formatListJson: heavy uses each row's retention", () => {
  const json = formatListJson(rows, 60, NOW);
  const heavy = Object.fromEntries(json.providers.map((p) => [p.name, p.heavy]));
  assert.deepEqual(heavy, { codex: false, grok: true, opencode: true });
});

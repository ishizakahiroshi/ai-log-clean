/**
 * last-run.json is written only by a run that reached the end. When the
 * scheduler reports a non-zero result for a start newer than last-run.json's
 * finishedAt, that job failed before the cleanup ran (npx fetch, PowerShell,
 * config load), and doctor / status must say so instead of repeating the
 * older success.
 * Run: node --test tests/last-exit-freshness.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkLastExit } from "../src/commands/doctor.mjs";
import { formatStatusLines } from "../src/commands/status.mjs";
import { formatSize } from "../src/utils/fs.mjs";

const OLD_SUCCESS = {
  finishedAt: "2026-07-01T03:00:30.000Z",
  exitCode: 0,
  dryRun: false,
  mode: "archive",
  totals: { files: 4, bytes: 1024 },
};
const NEWER_JOB_START = new Date("2026-07-02T03:00:00.000Z");
const OLDER_JOB_START = new Date("2026-07-01T03:00:00.000Z");
const NOW = new Date("2026-07-02T09:00:00.000Z");

test("doctor: a newer failed scheduled job wins over an older last-run success", () => {
  const r = checkLastExit({
    lastRun: OLD_SUCCESS,
    scheduleLastExitCode: 1,
    scheduleLastRun: NEWER_JOB_START,
  });
  assert.equal(r.status, "!!");
  assert.match(r.detail, /^1\b/);
  assert.match(r.detail, /job failed before run/);
});

test("doctor: the scheduler result for the same run as last-run does not override it", () => {
  const r = checkLastExit({
    lastRun: OLD_SUCCESS,
    scheduleLastExitCode: 1,
    scheduleLastRun: OLDER_JOB_START,
  });
  assert.equal(r.status, "ok");
  assert.equal(r.detail, "0");
});

test("doctor: a newer scheduled job that succeeded keeps the last-run result", () => {
  const r = checkLastExit({
    lastRun: OLD_SUCCESS,
    scheduleLastExitCode: 0,
    scheduleLastRun: NEWER_JOB_START,
  });
  assert.equal(r.status, "ok");
});

test("status: Result reports the newer failed job instead of the older success", () => {
  const lines = formatStatusLines({
    schedule: {
      installed: true,
      enabled: true,
      lastRun: NEWER_JOB_START,
      lastExitCode: 1,
    },
    lastRun: OLD_SUCCESS,
    lastRunPath: "/synthetic/last-run.json",
    now: NOW,
  });
  assert.equal(lines[3], "Result    exit 1 · job failed before run");
});

test("doctor / status: a job that has failed since install is reported without any last-run.json", () => {
  const schedule = { installed: true, enabled: true, lastRun: NEWER_JOB_START, lastExitCode: 1 };
  const lines = formatStatusLines({ schedule, lastRun: null, lastRunPath: "/synthetic/last-run.json", now: NOW });
  assert.equal(lines[3], "Result    exit 1 · job failed before run");
  const r = checkLastExit({ lastRun: null, scheduleLastExitCode: 1, scheduleLastRun: NEWER_JOB_START });
  assert.equal(r.status, "!!");
  assert.match(r.detail, /no run has finished yet/);
});

test("status: Result keeps last-run when the scheduler result is for that run", () => {
  const lines = formatStatusLines({
    schedule: {
      installed: true,
      enabled: true,
      lastRun: OLDER_JOB_START,
      lastExitCode: 0,
    },
    lastRun: OLD_SUCCESS,
    lastRunPath: "/synthetic/last-run.json",
    now: NOW,
  });
  assert.equal(lines[3], `Result    exit 0 · archived 4 files · ${formatSize(1024)}`);
});

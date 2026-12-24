/**
 * Linux scheduler implementation.
 *
 *   units     : ~/.config/systemd/user/ai-log-clean.{service,timer}
 *   trigger   : OnCalendar=*-*-* <at>:00
 *   enable    : systemctl --user enable --now ai-log-clean.timer
 *
 * --user systemd, no sudo. When XDG_RUNTIME_DIR is missing (some headless
 * setups) we still write the units and print a linger hint — we never run
 * `loginctl enable-linger` ourselves.
 */

import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildSystemdUnits,
  resolveNpxPath,
  runCommand,
  tryParseDate,
  TASK_LABEL,
  GITHUB_SPEC,
} from "./common.mjs";

export const UNIT_NAME = TASK_LABEL;

/** Indirection so tests can stand in for `systemctl` without a real systemd. */
export const deps = { runCommand };

function unitDir() {
  return join(homedir(), ".config", "systemd", "user");
}

function servicePath() {
  return join(unitDir(), `${UNIT_NAME}.service`);
}

function timerPath() {
  return join(unitDir(), `${UNIT_NAME}.timer`);
}

async function systemctl(args) {
  try {
    return await deps.runCommand("systemctl", ["--user", ...args]);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    return {
      code: 127,
      stdout: "",
      stderr:
        "systemctl not found: this system does not use systemd. " +
        `Run the cleanup from cron instead, for example: npx -y ${GITHUB_SPEC} run`,
    };
  }
}

export async function install(opts) {
  const npxPath = await resolveNpxPath();
  const { service, timer } = buildSystemdUnits({
    unitName: UNIT_NAME,
    npxPath,
    retentionDays: opts.retentionDays,
    delete: Boolean(opts.delete),
    ref: opts.ref,
    at: opts.at,
  });

  await mkdir(unitDir(), { recursive: true, mode: 0o755 });
  await writeFile(servicePath(), service, { encoding: "utf8", mode: 0o644 });
  await writeFile(timerPath(), timer, { encoding: "utf8", mode: 0o644 });

  const reload = await systemctl(["daemon-reload"]);
  if (reload.code === 127) {
    // Nothing can run these units here; do not leave a job that looks installed.
    await rm(servicePath(), { force: true });
    await rm(timerPath(), { force: true });
    throw new Error(reload.stderr);
  }
  if (reload.code !== 0) {
    const hint = lingerHint();
    throw new Error(
      `systemctl --user daemon-reload failed (exit ${reload.code}): ${(reload.stderr || reload.stdout).trim()}${hint}`,
    );
  }

  // Idempotent: disable first is unnecessary; enable --now restarts the timer
  const enable = await systemctl(["enable", "--now", `${UNIT_NAME}.timer`]);
  if (enable.code !== 0) {
    const hint = lingerHint();
    throw new Error(
      `systemctl --user enable --now ${UNIT_NAME}.timer failed (exit ${enable.code}): ${(enable.stderr || enable.stdout).trim()}${hint}`,
    );
  }

  if (!process.env.XDG_RUNTIME_DIR) {
    process.stderr.write(
      "note: XDG_RUNTIME_DIR is unset. On headless hosts the timer may not fire until you run `loginctl enable-linger $USER` (we will not run it for you).\n",
    );
  }
}

function lingerHint() {
  return (
    "\nIf this is a headless host without a user session, you may need " +
    "`loginctl enable-linger $USER` (not run automatically by ai-log-clean)."
  );
}

export async function uninstall() {
  await systemctl(["disable", "--now", `${UNIT_NAME}.timer`]).catch(() => {});
  await systemctl(["daemon-reload"]).catch(() => {});
  for (const p of [servicePath(), timerPath()]) {
    if (existsSync(p)) {
      await rm(p, { force: true });
    }
  }
  await systemctl(["daemon-reload"]).catch(() => {});
}

// `disable --now` removes the enable mark as well as stopping the timer. A bare
// `stop` leaves it enabled, so timers.target restarts it at the next login or
// boot (and Persistent=true then runs the missed day at once).
export async function disable() {
  const r = await systemctl(["disable", "--now", `${UNIT_NAME}.timer`]);
  if (r.code !== 0) {
    throw new Error(
      `systemctl --user disable --now ${UNIT_NAME}.timer failed: ${(r.stderr || r.stdout).trim()}`,
    );
  }
}

// Always `enable --now`: a bare `start` would succeed without restoring the
// enable mark that `disable` removed.
export async function enable() {
  const e = await systemctl(["enable", "--now", `${UNIT_NAME}.timer`]);
  if (e.code !== 0) {
    throw new Error(
      `systemctl --user enable --now ${UNIT_NAME}.timer failed: ${(e.stderr || e.stdout || "").trim()}`,
    );
  }
}

export async function status() {
  const installed = existsSync(timerPath()) || existsSync(servicePath());
  if (!installed) {
    return { installed: false, enabled: false };
  }

  // "enabled" means the timer comes back after login / reboot (the enable
  // mark), not that it happens to be running right now.
  const isEnabled = await systemctl(["is-enabled", `${UNIT_NAME}.timer`]);
  const enabledOut = (isEnabled.stdout || "").trim();
  const enabled = enabledOut === "enabled" || enabledOut === "static";

  // list-timers for next/last
  const timers = await systemctl([
    "list-timers",
    `${UNIT_NAME}.timer`,
    "--no-legend",
    "--no-pager",
  ]);
  let nextRun = null;
  let lastRun = null;
  // Typical: "Tue 2026-07-10 12:00:00 JST 1h left ... ai-log-clean.timer ..."
  // Parsing free-form is fragile; try show
  const show = await systemctl([
    "show",
    `${UNIT_NAME}.timer`,
    "--property=NextElapseUSecRealtime,LastTriggerUSec,ActiveState",
  ]);
  const props = Object.create(null);
  for (const line of (show.stdout || "").split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i === -1) continue;
    props[line.slice(0, i)] = line.slice(i + 1);
  }
  // systemd usec since epoch (or "n/a" / empty / 0)
  nextRun = systemdUsecToDate(props.NextElapseUSecRealtime);
  lastRun = systemdUsecToDate(props.LastTriggerUSec);

  let lastExitCode = null;
  const showSvc = await systemctl([
    "show",
    `${UNIT_NAME}.service`,
    "--property=ExecMainStatus,Result",
  ]);
  for (const line of (showSvc.stdout || "").split(/\r?\n/)) {
    if (line.startsWith("ExecMainStatus=")) {
      const n = Number.parseInt(line.slice("ExecMainStatus=".length), 10);
      if (Number.isFinite(n)) lastExitCode = n;
    }
  }

  // silence unused if list-timers failed
  void timers;

  return {
    installed: true,
    enabled,
    nextRun,
    lastRun,
    lastExitCode,
  };
}

/** Text of the registered job (systemd service unit), or null if absent. */
export async function readRegisteredJob() {
  try {
    return await readFile(servicePath(), "utf8");
  } catch {
    return null;
  }
}

/**
 * Convert systemd "show" microsecond timestamps to Date.
 * Accepts integer usec since Unix epoch; returns null for n/a / 0 / empty.
 */
export function systemdUsecToDate(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || s === "n/a" || s === "0") return null;
  // systemctl prints a wall-clock string in the local time zone, for example
  // "Thu 2026-12-24 12:00:00 JST". JS cannot parse most zone names (JST, CET,
  // "+08", ...), so read the date and time as local time and drop the rest.
  const wall = s.match(/^(?:[A-Za-z]{3}\s+)?(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:\s+\S+)?$/);
  if (wall) return tryParseDate(`${wall[1]} ${wall[2]}`);
  if (/[A-Za-z]{3}\s/.test(s) || s.includes("-")) {
    return tryParseDate(s);
  }
  const usec = Number.parseInt(s, 10);
  if (!Number.isFinite(usec) || usec <= 0) return null;
  return new Date(Math.floor(usec / 1000));
}

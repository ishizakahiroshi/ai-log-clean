/**
 * macOS scheduler implementation.
 *
 *   plist     : ~/Library/LaunchAgents/com.ai-log-clean.plist
 *   trigger   : StartCalendarInterval matching --at
 *   load      : launchctl bootstrap gui/$UID <plist>
 *
 * LaunchAgent runs in the user's GUI session, no sudo / no elevation.
 * Output is captured to ~/.ai-log-clean/cleanup.log.
 */

import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LOG_FILE, CONFIG_DIR } from "../config.mjs";
import {
  buildLaunchAgentPlist,
  resolveNpxPath,
  runCommand,
  tryParseDate,
  TASK_LABEL,
} from "./common.mjs";

export const LABEL = `com.${TASK_LABEL}`;

/** Indirection so tests can stand in for `launchctl` without a real launchd. */
export const deps = { runCommand };

function plistPath() {
  return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

function guiDomain() {
  // launchctl modern domains: gui/<uid>
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `gui/${uid}`;
}

function serviceTarget() {
  return `${guiDomain()}/${LABEL}`;
}

export async function install(opts) {
  const npxPath = await resolveNpxPath();
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });

  const plist = buildLaunchAgentPlist({
    label: LABEL,
    npxPath,
    retentionDays: opts.retentionDays,
    delete: Boolean(opts.delete),
    ref: opts.ref,
    at: opts.at,
    logPath: LOG_FILE,
  });
  const path = plistPath();

  // bootout first for idempotent re-install (ignore failure if not loaded)
  await deps.runCommand("launchctl", ["bootout", serviceTarget()]).catch(() => {});
  await writeFile(path, plist, { encoding: "utf8", mode: 0o644 });

  const boot = await deps.runCommand("launchctl", ["bootstrap", guiDomain(), path]);
  if (boot.code !== 0) {
    // Older macOS fallback: load -w
    const load = await deps.runCommand("launchctl", ["load", "-w", path]);
    if (load.code !== 0) {
      throw new Error(
        `launchctl bootstrap/load failed: ${(boot.stderr || boot.stdout || load.stderr || load.stdout).trim()}`,
      );
    }
  }
  // Ensure enabled
  await deps.runCommand("launchctl", ["enable", serviceTarget()]).catch(() => {});
}

export async function uninstall() {
  await deps.runCommand("launchctl", ["bootout", serviceTarget()]).catch(() => {});
  await deps.runCommand("launchctl", ["unload", "-w", plistPath()]).catch(() => {});
  const path = plistPath();
  if (existsSync(path)) {
    await rm(path, { force: true });
  }
}

/** True when the job is loaded in this login session (it will fire at --at). */
async function isLoaded() {
  return (await deps.runCommand("launchctl", ["print", serviceTarget()])).code === 0;
}

function requirePlist() {
  const path = plistPath();
  if (!existsSync(path)) {
    throw new Error(`LaunchAgent plist missing at ${path}; run install first`);
  }
  return path;
}

// `launchctl disable` only stops the job from being loaded again; a job that
// is already loaded keeps firing until logout. So disable also unloads it, and
// enable has to load it back.
export async function disable() {
  const path = requirePlist();
  const r = await deps.runCommand("launchctl", ["disable", serviceTarget()]);
  if (r.code !== 0) {
    // Older macOS fallback: unload -w records the disabled mark as well
    const u = await deps.runCommand("launchctl", ["unload", "-w", path]);
    if (u.code !== 0) {
      throw new Error(
        `launchctl disable failed: ${(r.stderr || r.stdout || u.stderr || "").trim()}`,
      );
    }
    return;
  }
  const out = await deps.runCommand("launchctl", ["bootout", serviceTarget()]);
  if (out.code !== 0 && (await isLoaded())) {
    throw new Error(
      `launchctl bootout failed, the job still runs until you log out: ${(out.stderr || out.stdout).trim()}`,
    );
  }
}

export async function enable() {
  const path = requirePlist();
  const r = await deps.runCommand("launchctl", ["enable", serviceTarget()]);
  if (r.code === 0) {
    if (await isLoaded()) return;
    const boot = await deps.runCommand("launchctl", ["bootstrap", guiDomain(), path]);
    if (boot.code === 0) return;
  }
  const load = await deps.runCommand("launchctl", ["load", "-w", path]);
  if (load.code !== 0) {
    throw new Error(
      `launchctl enable/load failed: ${(r.stderr || load.stderr || "").trim()}`,
    );
  }
}

/** True when `launchctl print-disabled` lists the job as disabled. */
async function isMarkedDisabled() {
  const r = await deps.runCommand("launchctl", ["print-disabled", guiDomain()]);
  // `"com.ai-log-clean" => disabled` (older macOS prints `=> true`)
  const m = (r.stdout || "").match(/"com\.ai-log-clean"\s*=>\s*(\w+)/);
  return m !== null && /^(disabled|true)$/.test(m[1]);
}

export async function status() {
  const path = plistPath();
  const installed = existsSync(path);
  if (!installed) {
    return { installed: false, enabled: false };
  }

  const print = await deps.runCommand("launchctl", ["print", serviceTarget()]);
  if (print.code !== 0) {
    // plist exists but not loaded → installed but disabled
    return { installed: true, enabled: false };
  }

  const text = print.stdout || "";

  // last exit status: "last exit code = 0" (varies by OS version)
  let lastExitCode = null;
  const exitMatch = text.match(/last exit code\s*=\s*(-?\d+)/i) ||
    text.match(/exit code\s*=\s*(-?\d+)/i);
  if (exitMatch) lastExitCode = Number.parseInt(exitMatch[1], 10);

  // next run is not always exposed; leave null if unknown
  let nextRun = null;
  const nextMatch = text.match(/next run time\s*=\s*(.+)/i);
  if (nextMatch) nextRun = tryParseDate(nextMatch[1].trim());

  return {
    installed: true,
    // Loaded is not enough: a job marked disabled is gone after the next login.
    enabled: !(await isMarkedDisabled()),
    nextRun,
    lastRun: null,
    lastExitCode,
  };
}

/** Text of the registered job (LaunchAgent plist), or null if absent. */
export async function readRegisteredJob() {
  try {
    return await readFile(plistPath(), "utf8");
  } catch {
    return null;
  }
}

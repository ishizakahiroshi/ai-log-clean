/**
 * Windows scheduler implementation.
 *
 *   Task name : ai-log-clean
 *   Trigger   : Daily at --at
 *   Action    : wscript.exe "<install-dir>\run-hidden.vbs" "<install-dir>\run.ps1"
 *
 * run.ps1 (generated at install) invokes:
 *   <absolute-npx.cmd> -y github:ishizakahiroshi/ai-log-clean[#<commit>] run [--retention-days N] [--delete]
 *   (#<commit> only with install --ref)
 *
 * Bundled assets/run-hidden.vbs is copied to %LOCALAPPDATA%\ai-log-clean\ so the
 * task does not depend on the npx cache directory layout.
 *
 * No elevation. Interactive user task — runs under the current user.
 */

import { mkdir, writeFile, copyFile, readFile, rm, rmdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  bundledRunHiddenVbsPath,
  buildWindowsRunPs1,
  resolveNpxPath,
  runCommand,
  parseAt,
  parseKeyValueList,
  tryParseDate,
  normalizeSchtasksLastResult,
  windowsInstallDir,
  TASK_LABEL,
} from "./common.mjs";

export const TASK_NAME = TASK_LABEL;

/**
 * Whether the task's definition file is still on disk under
 * %SystemRoot%\System32\Tasks. Task Scheduler answers "not found" both for a
 * task that is gone and for one this session may not read (for example a task
 * registered from an elevated prompt), and its messages are localized; the
 * file is a language-independent tie-breaker.
 * @param {string} name task name in the root folder
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export async function taskFileState(name) {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  try {
    await stat(join(root, "System32", "Tasks", name));
    return "present";
  } catch (err) {
    return err?.code === "ENOENT" ? "absent" : "unknown";
  }
}

/** Indirection so tests can stand in for schtasks / npx lookup / the task file. */
export const deps = { runCommand, resolveNpxPath, taskFileState };

/**
 * run.ps1 bytes: UTF-8 with a BOM. Windows PowerShell 5.1 (what
 * run-hidden.vbs launches) reads a BOM-less script as the ANSI code page, which
 * garbles a non-ASCII npx path (e.g. a user profile with a non-ASCII name).
 * @param {string} text
 * @returns {Buffer}
 */
export function encodeRunPs1(text) {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(String(text), "utf8")]);
}

function wscriptPath() {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(root, "System32", "wscript.exe");
}

function installPaths() {
  const dir = windowsInstallDir();
  return {
    dir,
    vbs: join(dir, "run-hidden.vbs"),
    ps1: join(dir, "run.ps1"),
    xml: join(dir, "task.xml"),
  };
}

/**
 * Task Scheduler XML (1.2). UTF-16 LE with BOM is what schtasks expects most
 * reliably when the file is handed to /XML.
 */
export function buildTaskXml({ wscript, vbsPath, ps1Path, at }) {
  const { hour, minute } = parseAt(at);
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  // StartBoundary date is arbitrary; the time-of-day drives the daily trigger.
  const startBoundary = `2020-01-01T${hh}:${mm}:00`;
  const args = `"${vbsPath}" "${ps1Path}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>ai-log-clean daily session log cleanup (https://github.com/ishizakahiroshi/ai-log-clean)</Description>
    <URI>\\${TASK_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${startBoundary}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXmlText(wscript)}</Command>
      <Arguments>${escapeXmlText(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function escapeXmlText(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function install(opts) {
  const npxPath = await deps.resolveNpxPath();
  const paths = installPaths();
  await mkdir(paths.dir, { recursive: true });

  const bundled = bundledRunHiddenVbsPath();
  if (!existsSync(bundled)) {
    throw new Error(`bundled run-hidden.vbs missing at ${bundled}`);
  }
  await copyFile(bundled, paths.vbs);

  const ps1 = buildWindowsRunPs1({
    npxPath,
    retentionDays: opts.retentionDays,
    delete: Boolean(opts.delete),
    ref: opts.ref,
  });
  await writeFile(paths.ps1, encodeRunPs1(ps1));

  const xml = buildTaskXml({
    wscript: wscriptPath(),
    vbsPath: paths.vbs,
    ps1Path: paths.ps1,
    at: opts.at,
  });
  // UTF-16 LE with BOM
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(xml, "utf16le");
  await writeFile(paths.xml, Buffer.concat([bom, body]));

  // Idempotent replace
  await deps.runCommand("schtasks.exe", ["/Delete", "/TN", TASK_NAME, "/F"]).catch(() => {});
  const created = await deps.runCommand("schtasks.exe", [
    "/Create",
    "/TN",
    TASK_NAME,
    "/XML",
    paths.xml,
    "/F",
  ]);
  if (created.code !== 0) {
    throw new Error(
      `schtasks /Create failed (exit ${created.code}): ${(created.stderr || created.stdout).trim()}`,
    );
  }
}

export async function uninstall() {
  const result = await deps.runCommand("schtasks.exe", ["/Delete", "/TN", TASK_NAME, "/F"]);
  if (result.code !== 0) {
    // Exit 1 covers both "no such task" (fine: uninstall is idempotent) and real
    // failures such as access denied, and the message text is localized. Ask
    // schtasks whether the task is still registered instead of reading the text.
    const failure = `schtasks /Delete failed (exit ${result.code}): ${(result.stderr || result.stdout || "").trim()}`;
    const query = await deps.runCommand("schtasks.exe", ["/Query", "/TN", TASK_NAME]);
    if (query.code === 0) {
      throw new Error(failure);
    }
    // /Query also failing is not proof: a task this session may not read is
    // reported as "not found" too. Only a missing task file means it is gone.
    // The file does not say why this session cannot reach the task, so the
    // message lists the likely causes instead of naming one.
    const file = await deps.taskFileState(TASK_NAME);
    if (file === "present") {
      throw new Error(
        `${failure}; a task named ${TASK_NAME} still exists but this session cannot read or remove it ` +
          "(for example it was registered from an elevated prompt or by another user, " +
          "or Task Scheduler is not running)",
      );
    }
    if (file !== "absent") {
      throw new Error(`${failure}; could not confirm whether the task is still registered`);
    }
  }
  // Leave install dir (run.ps1 / vbs) in place so a re-install is fast; purge is uninstall --purge.
  const paths = installPaths();
  try {
    await rm(paths.xml, { force: true });
  } catch {
    // ignore
  }
}

/** `uninstall --purge`: remove the files install put under %LOCALAPPDATA%. */
export async function purgeFiles() {
  const { dir, vbs, ps1, xml } = installPaths();
  for (const file of [vbs, ps1, xml]) await rm(file, { force: true });
  try {
    await rmdir(dir);
  } catch {
    // absent, or holds something install did not write
  }
}

/**
 * schtasks prints its reason in the console code page, which is unreadable
 * here on a localized Windows. Name the common case (nothing registered)
 * ourselves.
 */
async function changeError(verb, result) {
  const query = await deps.runCommand("schtasks.exe", ["/Query", "/TN", TASK_NAME]);
  if (query.code !== 0) {
    return new Error(`no scheduled task named ${TASK_NAME} is registered; run install first`);
  }
  return new Error(
    `schtasks ${verb} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`,
  );
}

export async function disable() {
  const result = await deps.runCommand("schtasks.exe", [
    "/Change",
    "/TN",
    TASK_NAME,
    "/DISABLE",
  ]);
  if (result.code !== 0) {
    throw await changeError("/DISABLE", result);
  }
}

export async function enable() {
  const result = await deps.runCommand("schtasks.exe", [
    "/Change",
    "/TN",
    TASK_NAME,
    "/ENABLE",
  ]);
  if (result.code !== 0) {
    throw await changeError("/ENABLE", result);
  }
}

/**
 * Asks the Task Scheduler cmdlets for one ASCII JSON line. `schtasks /Query`
 * is no substitute: its labels, weekday names and date order follow the
 * Windows display language and region.
 */
const STATUS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$t = Get-ScheduledTask -TaskPath '\\' -TaskName '${TASK_NAME}'`,
  "$i = $t | Get-ScheduledTaskInfo",
  "$f = { param($d) if ($d) { $d.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture) } }",
  "@{ enabled = [bool]$t.Settings.Enabled; next = [string](& $f $i.NextRunTime); last = [string](& $f $i.LastRunTime); result = [long]$i.LastTaskResult } | ConvertTo-Json -Compress",
].join("; ");

function powershellPath() {
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** @returns {Promise<{ enabled: boolean, next: string, last: string, result: number } | null>} */
async function queryTaskInfo() {
  try {
    const r = await deps.runCommand(powershellPath(), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      STATUS_SCRIPT,
    ]);
    if (r.code !== 0) return null;
    const info = JSON.parse(r.stdout);
    return typeof info?.enabled === "boolean" ? info : null;
  } catch {
    return null;
  }
}

export async function status() {
  const result = await deps.runCommand("schtasks.exe", [
    "/Query",
    "/TN",
    TASK_NAME,
    "/FO",
    "LIST",
    "/V",
  ]);
  if (result.code !== 0) {
    return { installed: false, enabled: false };
  }

  const info = await queryTaskInfo();
  if (info) {
    const last = tryParseDate(info.last);
    return {
      installed: true,
      enabled: info.enabled,
      nextRun: tryParseDate(info.next),
      // Task Scheduler uses a 1999-11-30 sentinel for "never ran".
      lastRun: last && last.getFullYear() >= 2000 ? last : null,
      // The cmdlet gives an unsigned number; `| 0` makes it signed like the
      // schtasks text, so npm's -4058 does not read as 4294963238.
      lastExitCode: Number.isInteger(info.result) ? normalizeSchtasksLastResult(info.result | 0) : null,
    };
  }

  // The cmdlets are unavailable (for example PowerShell is blocked by policy):
  // read what the schtasks text gives in the languages we know.
  const map = parseKeyValueList(result.stdout);
  const state = map["Scheduled Task State"] || map["タスクの状態"] || "";
  const statusText = map["Status"] || map["状態"] || "";
  let isEnabled = true;
  if (/disabled|無効/i.test(state) || /disabled|無効/i.test(statusText)) {
    isEnabled = false;
  } else if (/enabled|有効/i.test(state)) {
    isEnabled = true;
  }

  // schtasks /FO LIST /V keys differ by locale (EN / JA observed).
  const lastRunRaw =
    map["Last Run Time"] || map["前回の実行時刻"] || map["前回の実行"] || "";
  const nextRunRaw =
    map["Next Run Time"] || map["次回の実行時刻"] || map["次回の実行"] || "";
  // Non-verbose LIST only has "Next Run Time" / "次回の実行時刻" at top level
  const lastResult = map["Last Result"] || map["前回の結果"] || "";

  // Task Scheduler uses a 1999-11-30 sentinel for "never ran".
  let lastRun = tryParseDate(lastRunRaw);
  if (lastRun && lastRun.getFullYear() < 2000) lastRun = null;

  return {
    installed: true,
    enabled: isEnabled,
    nextRun: tryParseDate(nextRunRaw),
    lastRun,
    lastExitCode: normalizeSchtasksLastResult(lastResult),
  };
}

/** Test helper: read generated run.ps1 if present. */
export async function readInstalledRunPs1() {
  const { ps1 } = installPaths();
  if (!existsSync(ps1)) return null;
  return (await readFile(ps1, "utf8")).replace(/^﻿/, "");
}

/** Text of the registered job command (run.ps1), or null if absent. */
export async function readRegisteredJob() {
  try {
    return await readInstalledRunPs1();
  } catch {
    return null;
  }
}

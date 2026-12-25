/**
 * Windows scheduler: run.ps1 must carry a UTF-8 BOM (Windows PowerShell 5.1
 * reads a BOM-less script as the ANSI code page), and uninstall must not report
 * success while the scheduled task is still registered.
 * schtasks and the npx lookup are replaced; no real Task Scheduler is touched.
 * Run: node --test tests/windows-scheduler.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as windows from "../src/scheduler/windows.mjs";

// Synthetic install location with a non-ASCII user name.
const SYNTHETIC_NPX = "C:\\Users\\テスト利用者\\AppData\\Roaming\\npm\\npx.cmd"; // doxguard: allow Users

async function withFakeLocalAppData(t) {
  const base = await mkdtemp(join(tmpdir(), "alc-win-"));
  const saved = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = base;
  t.after(async () => {
    if (saved === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved;
    await rm(base, { recursive: true, force: true });
  });
  return base;
}

/** answers: keyed by the schtasks verb ("/Delete", "/Query", ...). */
function recordSchtasks(t, answers = {}) {
  const calls = [];
  t.mock.method(windows.deps, "runCommand", async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const a = answers[args[0]] ?? { code: 0 };
    return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  });
  return calls;
}

test("windows install: run.ps1 starts with a UTF-8 BOM and keeps a non-ASCII npx path", async (t) => {
  const base = await withFakeLocalAppData(t);
  t.mock.method(windows.deps, "resolveNpxPath", async () => SYNTHETIC_NPX);
  recordSchtasks(t);

  await windows.install({ at: "12:00", delete: false });

  const bytes = await readFile(join(base, "ai-log-clean", "run.ps1"));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(bytes.subarray(3).toString("utf8").includes(SYNTHETIC_NPX));

  const text = await windows.readRegisteredJob();
  assert.ok(!text.startsWith("\uFEFF"), "readRegisteredJob strips the BOM");
  assert.ok(text.includes(SYNTHETIC_NPX));
});

test("windows uninstall: exit 1 with the task still registered is an error", async (t) => {
  await withFakeLocalAppData(t);
  const calls = recordSchtasks(t, {
    "/Delete": { code: 1, stderr: "ERROR: synthetic refusal." },
    "/Query": { code: 0, stdout: "ai-log-clean  Ready" },
  });
  await assert.rejects(() => windows.uninstall(), /synthetic refusal/);
  assert.ok(calls.some((c) => c.includes("/Query")), "uninstall checks whether the task remains");
});

test("windows uninstall: exit 1 because the task is already gone is success", async (t) => {
  await withFakeLocalAppData(t);
  recordSchtasks(t, {
    "/Delete": { code: 1, stderr: "ERROR: synthetic missing task." },
    "/Query": { code: 1, stderr: "ERROR: synthetic missing task." },
  });
  t.mock.method(windows.deps, "taskFileState", async () => "absent");
  await windows.uninstall();
});

// Task Scheduler reports a task this session may not read (for example one
// registered from an elevated prompt) as "not found", so /Query failing is not
// proof that the task is gone. The file alone cannot say why this session
// cannot reach the task (elevated prompt, another user's task of the same name,
// Task Scheduler not running), so the message must not name a single cause.
test("windows uninstall: /Delete and /Query fail but the task file remains is an error", async (t) => {
  await withFakeLocalAppData(t);
  recordSchtasks(t, {
    "/Delete": { code: 1, stderr: "ERROR: synthetic refusal." },
    "/Query": { code: 1, stderr: "ERROR: synthetic missing task." },
  });
  t.mock.method(windows.deps, "taskFileState", async () => "present");
  await assert.rejects(() => windows.uninstall(), (err) => {
    assert.match(err.message, /still exists but this session cannot read or remove it/);
    assert.match(err.message, /another user/);
    assert.match(err.message, /Task Scheduler/);
    return true;
  });
});

test("windows uninstall: /Delete and /Query fail and the task file cannot be checked is an error", async (t) => {
  await withFakeLocalAppData(t);
  recordSchtasks(t, {
    "/Delete": { code: 1, stderr: "ERROR: synthetic refusal." },
    "/Query": { code: 1, stderr: "ERROR: synthetic refusal." },
  });
  t.mock.method(windows.deps, "taskFileState", async () => "unknown");
  await assert.rejects(() => windows.uninstall(), /could not confirm/);
});

test("windows taskFileState: reads the task file under SystemRoot\\System32\\Tasks", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "alc-sysroot-"));
  const saved = process.env.SystemRoot;
  process.env.SystemRoot = base;
  t.after(async () => {
    if (saved === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved;
    await rm(base, { recursive: true, force: true });
  });
  const tasks = join(base, "System32", "Tasks");
  await mkdir(tasks, { recursive: true });

  assert.equal(await windows.taskFileState("synthetic-task"), "absent");
  await writeFile(join(tasks, "synthetic-task"), "<Task/>");
  assert.equal(await windows.taskFileState("synthetic-task"), "present");
});

test("windows uninstall: other non-zero exit with the task still registered is an error", async (t) => {
  await withFakeLocalAppData(t);
  recordSchtasks(t, {
    "/Delete": { code: 5, stderr: "ERROR: synthetic failure." },
    "/Query": { code: 0 },
  });
  await assert.rejects(() => windows.uninstall(), /synthetic failure/);
});

// What schtasks prints on a Japanese Windows once its console code page has
// been read as UTF-8: no label or weekday survives.
const GARBLED_LIST =
  "\uFFFD^\uFFFDX\uFFFDN\uFFFD\uFFFD: \\\\ai-log-clean\r\n\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD: \uFFFD\uFFFD\uFFFD\uFFFD\r\nLast Run Time: 2026/12/22 \uFFFD\uFFFD 12:00:05\r\n";

test("windows status: does not depend on the Windows display language", async (t) => {
  t.mock.method(windows.deps, "runCommand", async (cmd) =>
    /powershell/i.test(cmd)
      ? {
          code: 0,
          stdout: '{"enabled":false,"next":"2026-12-24T03:00:00Z","last":"2026-12-23T03:00:05Z","result":1}\r\n',
          stderr: "",
        }
      : { code: 0, stdout: GARBLED_LIST, stderr: "" },
  );
  const s = await windows.status();
  assert.equal(s.installed, true);
  assert.equal(s.enabled, false);
  assert.equal(s.nextRun?.toISOString(), "2026-12-24T03:00:00.000Z");
  assert.equal(s.lastRun?.toISOString(), "2026-12-23T03:00:05.000Z");
  assert.equal(s.lastExitCode, 1);
});

test("windows status: never-ran task and unavailable cmdlets", async (t) => {
  const fake = t.mock.method(windows.deps, "runCommand", async (cmd) =>
    /powershell/i.test(cmd)
      ? { code: 0, stdout: '{"enabled":true,"next":"","last":"1999-11-30T00:00:00Z","result":267011}', stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
  );
  assert.deepEqual(await windows.status(), {
    installed: true,
    enabled: true,
    nextRun: null,
    lastRun: null,
    lastExitCode: null,
  });
  fake.mock.mockImplementation(async (cmd) =>
    /powershell/i.test(cmd)
      ? { code: 1, stdout: "", stderr: "synthetic policy block" }
      : { code: 0, stdout: "Scheduled Task State: Disabled\r\nLast Result: 1\r\n", stderr: "" },
  );
  const s = await windows.status();
  assert.equal(s.enabled, false);
  assert.equal(s.lastExitCode, 1);
});

// Get-ScheduledTaskInfo returns the result as an unsigned number, schtasks
// prints the same bits signed. Node and npm exit codes such as -4058 (ENOENT)
// must read the same from both.
test("windows status: a negative exit code keeps its sign", async (t) => {
  let cmdlets = true;
  t.mock.method(windows.deps, "runCommand", async (cmd) => {
    if (!/powershell/i.test(cmd)) return { code: 0, stdout: "Last Result: -4058\r\n", stderr: "" };
    return cmdlets
      ? {
          code: 0,
          stdout: '{"enabled":true,"next":"","last":"2026-12-23T03:00:05Z","result":4294963238}',
          stderr: "",
        }
      : { code: 1, stdout: "", stderr: "synthetic policy block" };
  });
  assert.equal((await windows.status()).lastExitCode, -4058);
  cmdlets = false;
  assert.equal((await windows.status()).lastExitCode, -4058);
});

for (const verb of ["disable", "enable"]) {
  test(`windows ${verb}: says to run install when no task is registered`, async (t) => {
    recordSchtasks(t, {
      "/Change": { code: 1, stderr: "\uFFFD\uFFFD\uFFFD" },
      "/Query": { code: 1, stderr: "\uFFFD\uFFFD\uFFFD" },
    });
    await assert.rejects(() => windows[verb](), /no scheduled task named ai-log-clean is registered; run install first/);
  });
}

/**
 * `uninstall --purge` in a child process: the config directory is fixed when
 * the modules load, so home and LOCALAPPDATA must point into a temp folder
 * before that. schtasks / launchctl / systemctl are replaced.
 */
function purgeInChild(t, { taskState }) {
  const home = mkdtempSync(join(tmpdir(), "alc-purge-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const local = join(home, "AppData", "Local");
  const installDir = join(local, "ai-log-clean");
  const configDir = join(home, ".ai-log-clean");
  for (const d of [installDir, join(configDir, "restored")]) mkdirSync(d, { recursive: true });
  for (const f of ["run.ps1", "run-hidden.vbs", "task.xml"]) writeFileSync(join(installDir, f), "synthetic");
  writeFileSync(join(configDir, "config.toml"), "[defaults]\nretention_days = 60\n");
  writeFileSync(join(configDir, "restored", "1798200000000-0123abcd.jsonl"), '"synthetic"\n');
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const url = (...p) => JSON.stringify(new URL(`file:///${join(src, ...p).replace(/\\/g, "/").replace(/^\//, "")}`).href);
  const code = taskState === "absent" ? 0 : 1;
  const harness = `
    for (const os of ["windows", "macos", "linux"]) {
      const { deps } = await import(${url("scheduler", "X.mjs")}.replace("X.mjs", os + ".mjs"));
      deps.runCommand = async () => ({ code: ${code}, stdout: "", stderr: "synthetic refusal" });
      deps.taskFileState = async () => ${JSON.stringify(taskState)};
    }
    const { run } = await import(${url("commands", "uninstall.mjs")});
    process.exitCode = await run(["--purge"]);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", harness], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: join(home, "AppData", "Roaming") },
  });
  return { r, installDir, configDir };
}

test("uninstall --purge removes the config and, on Windows, the installed scripts", (t) => {
  const { r, installDir, configDir } = purgeInChild(t, { taskState: "absent" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(configDir), false);
  if (process.platform === "win32") assert.equal(existsSync(installDir), false);
});

test("windows uninstall --purge: exits 1 while the task may still be registered", (t) => {
  if (process.platform !== "win32") {
    t.skip("only the Windows backend can tell");
    return;
  }
  const { r, installDir, configDir } = purgeInChild(t, { taskState: "present" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /synthetic refusal/);
  assert.match(r.stderr, /may still be registered/);
  assert.equal(existsSync(configDir), false, "the config is still purged as asked");
  assert.equal(existsSync(join(installDir, "run.ps1")), true, "the scripts of a live task stay");
});

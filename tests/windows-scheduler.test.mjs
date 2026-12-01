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
import { join } from "node:path";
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

/**
 * Logs put back by `quarantine restore` keep their old dates. The cleanup must
 * leave them alone for 30 days, whole sessions at a time, say how many there
 * are, and carry on when the list of restored logs is damaged.
 *
 * All data is synthetic; the CLI runs in a child process whose home-derived
 * paths point into a temp home.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { findRestored } from "../src/utils/restored.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
const DAY = 24 * 60 * 60 * 1000;

async function makeHome(t) {
  const home = await fs.mkdtemp(join(tmpdir(), "alc-kept-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const p = (...parts) => join(home, ...parts);
  return {
    home,
    codex: (name) => p(".codex", "sessions", `rollout-${name}.jsonl`),
    copilotSession: (id) => p(".copilot", "session-state", id),
    agy: (...parts) => p(".gemini", "antigravity-cli", ...parts),
    quarantine: (...parts) => p(".ai-log-clean", "quarantine", ...parts),
    list: (...parts) => p(".ai-log-clean", "restored", ...parts),
    cli: (...args) => cli(home, args),
    cliWith: (preload, ...args) => cli(home, args, [`--import=data:text/javascript,${encodeURIComponent(preload)}`]),
  };
}

function cli(home, args, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, CLI, ...args], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_CONFIG_HOME: join(home, ".config"),
        NO_COLOR: "1",
      },
      timeout: 60_000,
    });
    const r = { out: "", err: "" };
    child.stdout.on("data", (d) => (r.out += d));
    child.stderr.on("data", (d) => (r.err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ ...r, code }));
  });
}

async function writeAged(path, ageDays, body = "synthetic") {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, body);
  const t = new Date(Date.now() - ageDays * DAY);
  await fs.utimes(path, t, t);
  return path;
}

/** Archive what is old, then put all of it back. */
async function archiveAndRestore(h) {
  const run = await h.cli("run");
  assert.equal(run.code, 0, run.err);
  const [date] = await fs.readdir(h.quarantine());
  const back = await h.cli("quarantine", "restore", date);
  assert.equal(back.code, 0, back.err);
  return back;
}

/** Make the restores `days` older: the name of a list file starts with the time. */
async function ageList(h, days) {
  for (const name of await fs.readdir(h.list())) {
    const aged = name.replace(/^\d+/, (ms) => String(Number(ms) - days * DAY));
    await fs.rename(h.list(name), h.list(aged));
  }
}

test("a restored log is left alone for 30 days, then cleaned again", async (t) => {
  const h = await makeHome(t);
  const log = await writeAged(h.codex("a"), 90);
  const other = h.codex("other");
  const back = await archiveAndRestore(h);
  assert.match(back.out, /not cleaned for 30 days/);
  assert.doesNotMatch(back.out, /next run may/);
  // A job pinned to a commit without this feature would still clean them.
  assert.match(back.out, /install --ref.* older commit .*re-run install/);

  await writeAged(other, 90);
  const run = await h.cli("run");
  assert.equal(run.code, 0, run.err);
  assert.equal(existsSync(log), true, "the restored log stays");
  assert.equal(existsSync(other), false, "another old log is still archived");
  assert.match(run.out, /codex .*candidates=1 .*kept-restored=1 .*archived=1/);

  await ageList(h, 29);
  assert.equal((await h.cli("run", "--delete")).code, 0);
  assert.equal(existsSync(log), true, "also with --delete, and up to day 30");

  await ageList(h, 1);
  assert.match((await h.cli("--dry-run")).out, /codex .*candidates=1 /);
  assert.equal((await fs.readdir(h.list())).length, 1, "a dry run removes nothing");
  assert.equal((await h.cli("run")).code, 0);
  assert.equal(existsSync(log), false, "cleaned again after 30 days");
  assert.deepEqual(await fs.readdir(h.list()), [], "the expired list is removed");
});

test("--dry-run, status and doctor say how many restored logs are kept", async (t) => {
  const h = await makeHome(t);
  await writeAged(h.codex("a"), 90);
  await writeAged(h.codex("b"), 90);
  for (const args of [["--dry-run"], ["status"], ["doctor"]]) {
    assert.doesNotMatch((await h.cli(...args)).out, /restored/i, "nothing to say before a restore");
  }
  await archiveAndRestore(h);

  assert.match((await h.cli("--dry-run")).out, /restored logs kept: 2 items · 18 B/);
  const json = JSON.parse((await h.cli("--dry-run", "--json")).out);
  assert.deepEqual(json.kept_restored, { items: 2, bytes: 18 });
  assert.deepEqual(json.totals, { files: 0, bytes: 0, capped: false });
  assert.match((await h.cli("status")).out, /^Restored\s+2 files kept/m);
  assert.deepEqual(JSON.parse((await h.cli("status", "--json")).out).restored, { files: 2, problems: [] });
  assert.match((await h.cli("doctor")).out, /Restored\s+--\s+2 files kept/);

  await fs.rm(h.codex("b"));
  assert.match((await h.cli("status")).out, /^Restored\s+1 files kept/m, "a deleted log is not counted");
  assert.match((await h.cli("--help")).out, /30 days/);
});

test("a session made of several files is kept whole", async (t) => {
  const h = await makeHome(t);
  const session = h.copilotSession("s1");
  const brain = h.agy("brain", "c1");
  const db = (suffix) => h.agy("conversations", `c1.db${suffix}`);
  await writeAged(join(session, "events", "1.json"), 90);
  await writeAged(join(brain, "plan.md"), 90);
  for (const suffix of ["", "-shm", "-wal"]) await writeAged(db(suffix), 90);
  await archiveAndRestore(h);

  // Members that were not part of the restore belong to the same session.
  await writeAged(join(session, "later.json"), 80);
  const [name] = await fs.readdir(h.list());
  const lines = (await fs.readFile(h.list(name), "utf8")).split("\n");
  await fs.writeFile(h.list(name), lines.filter((l) => !/c1\.db"|-shm"/.test(l)).join("\n"));

  const other = await writeAged(h.agy("conversations", "c2.db"), 90);
  for (const args of [["run"], ["run", "--budget", "1"]]) {
    const run = await h.cli(...args);
    assert.equal(run.code, 0, run.err);
    for (const path of [join(session, "events", "1.json"), join(session, "later.json"), join(brain, "plan.md"),
      db(""), db("-shm"), db("-wal")]) {
      assert.equal(existsSync(path), true, `${args.join(" ")}: ${path}`);
    }
  }
  assert.equal(existsSync(other), false, "another conversation is still archived");
});

test("findRestored: a path matches as the file system compares names, and only its own session", () => {
  const dir = join(tmpdir(), "Synthetic", "session-state");
  const session = { path: join(dir, "s1") };
  const others = [{ path: join(dir, "s10") }, { path: join(dir, "s1.log") }];
  const find = (path) => [...findRestored("copilot", [session, ...others], [path])];
  assert.deepEqual(find(join(dir, "s1", "events", "1.json")), [session]);
  const otherCase = join(dir, "S1", "events", "1.json");
  const caseMatters = process.platform !== "win32" && process.platform !== "darwin";
  assert.deepEqual(find(otherCase), caseMatters ? [] : [session]);
});

test("budget: restored logs are not selected and do not push out other logs", async (t) => {
  const h = await makeHome(t);
  const restored = await writeAged(h.codex("restored"), 90, "r".repeat(1000));
  await archiveAndRestore(h);
  const older = await writeAged(h.codex("older"), 20, "o".repeat(100));
  const newer = await writeAged(h.codex("newer"), 10, "n".repeat(100));

  const run = await h.cli("run", "--budget", "150", "--json");
  assert.equal(run.code, 0, run.err);
  assert.equal(existsSync(restored), true);
  assert.equal(existsSync(older), false, "the oldest other log goes to meet the limit");
  assert.equal(existsSync(newer), true, "the restored log does not count, so this one fits");
  const report = JSON.parse(run.out);
  assert.deepEqual(report.budget, { budget_bytes: 150, total_bytes: 200, after_bytes: 100 });
  assert.deepEqual(report.kept_restored, { items: 1, bytes: 1000 });
  assert.match((await h.cli("--dry-run", "--budget", "150")).out, /restored logs kept: .*not counted in the budget/);
});

test("a damaged or unreadable list is reported and stops neither run nor restore", async (t) => {
  const h = await makeHome(t);
  const a = await writeAged(h.codex("a"), 90);
  await writeAged(h.codex("b"), 90);
  await archiveAndRestore(h);
  const [name] = await fs.readdir(h.list());
  await fs.writeFile(h.list(name), `${JSON.stringify(a)}\n{"torn`);
  const unreadable = `${Date.now()}-0123abcd.jsonl`;
  await fs.mkdir(h.list(unreadable));

  for (const args of [["--dry-run"], ["run"]]) {
    const run = await h.cli(...args);
    assert.equal(run.code, 0, run.err);
    assert.ok(run.err.includes(`~/.ai-log-clean/restored/${name} is damaged`), run.err);
    assert.match(run.err, new RegExp(`cannot read ~/\\.ai-log-clean/restored/${unreadable}`));
    assert.match(run.err, /archived again/);
    assert.match(run.err, /removing it stops this message .*still protects/, "the readable part is still in use");
  }
  assert.equal(existsSync(a), true, "the readable part still counts");
  assert.equal(existsSync(h.codex("b")), false, "the cleanup went on");
  for (const command of ["status", "doctor"]) {
    assert.ok((await h.cli(command)).out.includes(`${name} is damaged`), command);
  }

  // Not writable at all: a file is where the directory should be.
  await fs.rm(h.list(), { recursive: true });
  await fs.writeFile(h.list(), "synthetic");
  const [date] = await fs.readdir(h.quarantine());
  const back = await h.cli("quarantine", "restore", date);
  assert.equal(back.code, 0, back.err);
  assert.equal(existsSync(h.codex("b")), true, "the log is back");
  assert.match(back.err, /could not record the restored logs \(\w+\).*next run may clean them again/);
  assert.doesNotMatch(back.out, /not cleaned for 30 days/);
  const run = await h.cli("run", "--delete");
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /cannot read ~\/\.ai-log-clean\/restored \(\w+\).*may be deleted/);
});

test("an empty list is reported as damaged", async (t) => {
  const h = await makeHome(t);
  await writeAged(h.codex("a"), 90);
  await archiveAndRestore(h);
  const [name] = await fs.readdir(h.list());
  await fs.writeFile(h.list(name), ""); // what a power failure can leave behind
  await ageList(h, 1);
  const run = await h.cli("run");
  assert.equal(run.code, 0, run.err);
  assert.match(run.err, /restored\/\d+-[0-9a-f]{8}\.jsonl is damaged/);
  assert.match((await h.cli("status")).out, /^Restored .*is damaged/m);
});

test("a log that is back is recorded even when the restore is stopped right then", async (t) => {
  const h = await makeHome(t);
  const log = await writeAged(h.codex("a"), 90);
  assert.equal((await h.cli("run")).code, 0);
  const [date] = await fs.readdir(h.quarantine());
  const stopAfterPlacing = `
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { link } = fsp;
    fsp.link = async (...args) => { await link(...args); process.exit(9); };
    syncBuiltinESMExports();`;
  assert.equal((await h.cliWith(stopAfterPlacing, "quarantine", "restore", date)).code, 9);
  assert.equal(existsSync(log), true, "the log is back");

  const run = await h.cli("run", "--delete");
  assert.equal(run.code, 0, run.err);
  assert.equal(existsSync(log), true, "and stays");
});

test("a dry-run restore and a run without restored logs write no list", async (t) => {
  const h = await makeHome(t);
  await writeAged(h.codex("a"), 90);
  const run = await h.cli("run");
  assert.doesNotMatch(run.out + run.err, /restored/i);
  const [date] = await fs.readdir(h.quarantine());
  assert.equal((await h.cli("quarantine", "restore", date, "--dry-run")).code, 0);
  assert.equal(existsSync(h.list()), false);
});

test("restores and runs at the same time lose no entry", async (t) => {
  const h = await makeHome(t);
  const dates = [1, 2, 3, 4].map((n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10));
  const logs = [];
  for (const date of dates) {
    for (let i = 0; i < 25; i++) {
      const name = `rollout-${date}-${i}.jsonl`;
      await writeAged(h.quarantine(date, "codex", name), 90);
      logs.push(h.codex(`${date}-${i}`));
    }
  }
  const expired = h.list(`${Date.now() - 31 * DAY}-0123abcd.jsonl`);
  await writeAged(expired, 31, '"synthetic"\n');
  const results = await Promise.all([
    ...dates.map((date) => h.cli("quarantine", "restore", date)),
    h.cli("run", "--provider", "copilot"),
    h.cli("run", "--provider", "copilot"),
  ]);
  for (const r of results) assert.deepEqual([r.code, r.err], [0, ""]);
  assert.equal(existsSync(expired), false);

  const run = await h.cli("run");
  assert.equal(run.code, 0, run.err);
  assert.equal(run.err, "");
  assert.match(run.out, /kept-restored=100 /);
  assert.deepEqual(logs.filter((path) => !existsSync(path)), []);
});

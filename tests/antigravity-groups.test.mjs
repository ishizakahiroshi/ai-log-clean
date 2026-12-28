/**
 * An Antigravity conversation is a SQLite group (`<id>.db` + `-wal` +
 * `-shm`). Budget mode and `--max-deletes` must treat the group as one unit:
 * archiving only the `.db` of a conversation whose WAL is still being written
 * (or stopping the cap in the middle of a group) splits the database.
 *
 * All fixtures are synthetic and live under os.tmpdir(); the CLI runs in a
 * child process whose home-derived paths point into that temp home.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";

import { budgetCandidateKey, selectBudgetCandidates } from "../src/utils/budget.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
const DAY = 24 * 60 * 60 * 1000;

async function makeHome(t) {
  const home = await fs.mkdtemp(join(tmpdir(), "alc-agy-group-"));
  t.after(async () => {
    const target = resolve(home);
    const rel = relative(resolve(tmpdir()), target);
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel));
    assert.ok(basename(target).startsWith("alc-agy-group-"));
    await fs.rm(target, { recursive: true, force: true });
  });
  const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  await fs.mkdir(conversations, { recursive: true });
  return { home, conversations };
}

async function writeAged(path, body, ageDays) {
  await fs.writeFile(path, body);
  const t = new Date(Date.now() - ageDays * DAY);
  await fs.utimes(path, t, t);
}

function cli(home, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      NO_COLOR: "1",
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function withHome(home, fn) {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn();
  } finally {
    process.env.HOME = savedHome;
    process.env.USERPROFILE = savedUserProfile;
  }
}

test("antigravity scan: every file of a SQLite group carries the group's latest time and key", async (t) => {
  const { home, conversations } = await makeHome(t);
  await writeAged(join(conversations, "c1.db"), "synthetic-db", 90);
  await writeAged(join(conversations, "c1.db-wal"), "synthetic-wal", 1);
  await writeAged(join(conversations, "c1.db-shm"), "synthetic-shm", 1);

  const found = await withHome(home, async () => {
    const provider = await import("../src/providers/antigravity.mjs");
    return provider.scan(new Date(8_640_000_000_000_000));
  });
  const group = found.filter((c) => basename(c.path).startsWith("c1.db"));
  assert.equal(group.length, 3);
  const times = new Set(group.map((c) => c.lastWriteTime.getTime()));
  assert.equal(times.size, 1, "all members share one time");
  assert.ok([...times][0] > Date.now() - 2 * DAY, "the shared time is the newest member's");
  const keys = new Set(group.map((c) => c.groupKey));
  assert.equal(keys.size, 1);
  assert.equal(typeof [...keys][0], "string");
  assert.equal(basename(group[0].path), "c1.db", "the .db goes first");
});

test("selectBudgetCandidates: adds a SQLite group whole or not at all", () => {
  const entry = (path, size, time, groupKey) => ({
    provider: "antigravity",
    candidate: { path, size, lastWriteTime: new Date(time), ...(groupKey ? { groupKey } : {}) },
  });
  // Pre-fix shape: the .db keeps its own old mtime, so only it would be added.
  const entries = [
    entry("/synthetic/conversations/g.db", 100, "2026-01-01T00:00:00Z", "conversations/g.db"),
    entry("/synthetic/conversations/g.db-wal", 100, "2026-05-01T00:00:00Z", "conversations/g.db"),
    entry("/synthetic/log/cli-a.log", 100, "2026-03-01T00:00:00Z"),
  ];
  const result = selectBudgetCandidates(entries, new Set(), 200);
  const inGroup = entries
    .slice(0, 2)
    .map((e) => result.selectedKeys.has(budgetCandidateKey(e.provider, e.candidate)));
  assert.deepEqual(inGroup, [inGroup[0], inGroup[0]], "group members are selected together");
  assert.ok(result.afterBytes <= 200);
  // The group's newest member is younger than the log, so the log goes first.
  assert.ok(result.selectedKeys.has(budgetCandidateKey(entries[2].provider, entries[2].candidate)));
  assert.equal(inGroup[0], false);
});

test("selectBudgetCandidates: a retention-selected member pulls in its whole group", () => {
  const entries = [
    { provider: "antigravity", candidate: { path: "/s/g.db", size: 10, lastWriteTime: new Date(0), groupKey: "k" } },
    { provider: "antigravity", candidate: { path: "/s/g.db-wal", size: 10, lastWriteTime: new Date(0), groupKey: "k" } },
  ];
  const retention = new Set([budgetCandidateKey("antigravity", entries[0].candidate)]);
  const result = selectBudgetCandidates(entries, retention, 1_000_000);
  assert.equal(result.selectedKeys.size, 2);
});

test("run with a budget does not archive the .db of a conversation whose WAL is fresh", async (t) => {
  const { home, conversations } = await makeHome(t);
  await writeAged(join(conversations, "c1.db"), "synthetic-db", 90);
  await writeAged(join(conversations, "c1.db-wal"), "synthetic-wal", 1);
  await writeAged(join(conversations, "c1.db-shm"), "synthetic-shm", 1);

  const r = cli(home, ["run", "--provider", "antigravity", "--budget", "1GB"]);
  assert.equal(r.code, 0, r.err);
  for (const name of ["c1.db", "c1.db-wal", "c1.db-shm"]) {
    assert.ok(existsSync(join(conversations, name)), `${name} stays in place`);
  }
});

test("run --max-deletes never stops in the middle of a SQLite group", async (t) => {
  const { home, conversations } = await makeHome(t);
  await writeAged(join(conversations, "c2.db"), "synthetic-db", 90);
  await writeAged(join(conversations, "c2.db-shm"), "synthetic-shm", 90);
  await writeAged(join(conversations, "c2.db-wal"), "synthetic-wal", 90);

  const r = cli(home, ["run", "--provider", "antigravity", "--max-deletes", "2"]);
  assert.equal(r.code, 0, r.err);
  const left = ["c2.db", "c2.db-shm", "c2.db-wal"].map((n) => existsSync(join(conversations, n)));
  assert.deepEqual(left, [true, true, true], "the group is left for a later run");
  assert.match(r.out, /capped/);

  const r2 = cli(home, ["run", "--provider", "antigravity", "--max-deletes", "3"]);
  assert.equal(r2.code, 0, r2.err);
  const left2 = ["c2.db", "c2.db-shm", "c2.db-wal"].map((n) => existsSync(join(conversations, n)));
  assert.deepEqual(left2, [false, false, false], "a cap that fits the group moves it whole");
});

test("excluding one SQLite file protects the whole group before retention and budget", async (t) => {
  const { home, conversations } = await makeHome(t);
  await fs.mkdir(join(home, ".ai-log-clean"));
  await fs.writeFile(join(home, ".ai-log-clean", "config.toml"),
    '[providers.antigravity]\nexclude_files = ["conversations/keep.db-wal"]\n');
  const group = ["keep.db", "keep.db-shm", "keep.db-wal"];
  for (const name of [...group, "other.db"]) await writeAged(join(conversations, name), "x", 90);
  const plan = cli(home, ["run", "--dry-run", "--json"]);
  assert.equal(JSON.parse(plan.out).totals.files, 1);
  const result = cli(home, ["run", "--budget", "0", "--delete", "--json"]);
  assert.equal(result.code, 0, result.err);
  assert.equal(JSON.parse(result.out).budget.total_bytes, 1);
  assert.deepEqual((await fs.readdir(conversations)).sort(), group);
});

test("antigravity scan: incomplete metadata cannot make a whole session eligible", async (t) => {
  const { home, conversations } = await makeHome(t);
  const brain = join(dirname(conversations), "brain", "example");
  await fs.mkdir(brain, { recursive: true });
  await writeAged(join(brain, "old.jsonl"), "old", 90);
  await writeAged(join(conversations, "a.db"), "db", 90);
  await writeAged(join(conversations, "other.db"), "other", 90);
  const busy = [join(brain, "new.jsonl"), join(conversations, "a.db-wal")];
  for (const path of busy) await writeAged(path, "new", 1);
  const stat = fs.stat;
  t.mock.method(fs, "stat", async (path, ...args) => {
    if (busy.includes(path)) throw Object.assign(new Error("busy"), { code: "EACCES" });
    return stat(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const found = await withHome(home, async () => {
    const provider = await import("../src/providers/antigravity.mjs");
    return provider.scan(new Date(Date.now() - 60 * DAY));
  });
  assert.deepEqual(found.map((c) => basename(c.path)), ["other.db"]);
});

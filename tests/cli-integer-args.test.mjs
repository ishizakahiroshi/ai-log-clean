/**
 * `--retention-days` and `--max-deletes` take whole numbers only. A value
 * such as `7.5`, `7days` or `1e3` used to be cut down to its leading digits
 * and the pass ran with that number; it must now stop with exit 2 before any
 * log is moved.
 *
 * Fixtures are synthetic: one old Codex rollout file in a temp home. The CLI
 * runs in a child process whose home-derived paths point into that home, and
 * every case is limited to `--provider codex`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCliInteger } from "../src/utils/cli-integer.mjs";
import { planInstallRetention } from "../src/commands/install.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
const DAY = 24 * 60 * 60 * 1000;

async function makeHome(t) {
  const home = await fs.mkdtemp(join(tmpdir(), "alc-int-args-"));
  t.after(async () => {
    const target = resolve(home);
    const rel = relative(resolve(tmpdir()), target);
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel));
    assert.ok(basename(target).startsWith("alc-int-args-"));
    await fs.rm(target, { recursive: true, force: true });
  });
  const dayDir = join(home, ".codex", "sessions", "2026", "01", "01");
  await fs.mkdir(dayDir, { recursive: true });
  const file = join(dayDir, "rollout-synthetic.jsonl");
  await fs.writeFile(file, '{"synthetic":true}\n');
  const old = new Date(Date.now() - 30 * DAY);
  await fs.utimes(file, old, old);
  return { home, file, mtimeMs: (await fs.stat(file)).mtimeMs };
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

test("parseCliInteger accepts plain decimal integers at or above the minimum", () => {
  assert.equal(parseCliInteger("1", { min: 1 }), 1);
  assert.equal(parseCliInteger("60", { min: 1 }), 60);
  assert.equal(parseCliInteger("007", { min: 1 }), 7);
  assert.equal(parseCliInteger("0", { min: 0 }), 0);
  assert.equal(parseCliInteger(String(Number.MAX_SAFE_INTEGER), { min: 0 }), Number.MAX_SAFE_INTEGER);
});

test("parseCliInteger rejects fractions, units, exponents, signs and unsafe sizes", () => {
  for (const raw of [
    "7.5",
    "7days",
    "1e3",
    "",
    " 7",
    "7 ",
    "+7",
    "-1",
    "0x10",
    "7_000",
    "٣", // a non-ASCII digit
    String(Number.MAX_SAFE_INTEGER + 1),
    "9007199254740993",
  ]) {
    assert.equal(parseCliInteger(raw, { min: 0 }), null, JSON.stringify(raw));
  }
  assert.equal(parseCliInteger("0", { min: 1 }), null);
});

test("install --retention-days uses the same check", () => {
  assert.deepEqual(planInstallRetention({ flag: "30", cfg: null }), {
    jobRetentionDays: 30,
    claudeRetentionDays: 30,
  });
  for (const flag of ["7.5", "7days", "1e3", "0", "9007199254740993"]) {
    assert.throws(() => planInstallRetention({ flag, cfg: null }), /--retention-days/, flag);
  }
});

for (const [flag, value] of [
  ["--retention-days", "7days"],
  ["--retention-days", "7.5"],
  ["--retention-days", "1e3"],
  ["--retention-days", "9007199254740993"],
  ["--retention-days", "0"],
  ["--max-deletes", "7days"],
  ["--max-deletes", "7.5"],
  ["--max-deletes", "1e3"],
  ["--max-deletes", "9007199254740993"],
  ["--max-deletes", "-1"],
]) {
  test(`run ${flag}=${value} stops with exit 2 and leaves the logs alone`, async (t) => {
    const { home, file, mtimeMs } = await makeHome(t);
    // No --dry-run: a regression would really archive the old file.
    const r = cli(home, ["run", "--provider", "codex", `${flag}=${value}`]);
    assert.equal(r.code, 2, `stdout was:\n${r.out}`);
    assert.equal(r.out, "", "nothing may run before the value is rejected");
    assert.match(r.err, new RegExp(`${flag} must be`));
    assert.ok(r.err.includes(JSON.stringify(value)), `stderr names the value: ${r.err}`);
    assert.ok(existsSync(file), "the session file is still in place");
    assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
    assert.equal(existsSync(join(home, ".ai-log-clean", "quarantine")), false);
  });
}

test("control: a valid --retention-days archives the old file", async (t) => {
  const { home, file } = await makeHome(t);
  const r = cli(home, ["run", "--provider", "codex", "--retention-days", "7"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(existsSync(file), false, "the fixture is in scope for a real pass");
  assert.ok(existsSync(join(home, ".ai-log-clean", "quarantine")));
});

test("control: --max-deletes 0 is still accepted and acts on nothing", async (t) => {
  const { home, file, mtimeMs } = await makeHome(t);
  const r = cli(home, ["run", "--provider", "codex", "--retention-days", "7", "--max-deletes", "0"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(file));
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
});

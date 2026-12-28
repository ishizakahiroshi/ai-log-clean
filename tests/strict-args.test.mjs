/**
 * Option parsing must be strict: a value glued to a boolean flag
 * (`--delete=false`) or a misspelled flag (`--dryrun`) has to stop with
 * exit 2 instead of running a real (or deleting) cleanup.
 *
 * The CLI runs in a child process whose every home-derived path points into
 * a synthetic temp home, so a regression cannot reach real session logs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import * as installCmd from "../src/commands/install.mjs";
import * as uninstallCmd from "../src/commands/uninstall.mjs";

const { parseInstallArgs } = installCmd;
const { parseUninstallArgs } = uninstallCmd;

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");
const home = mkdtempSync(join(tmpdir(), "alc-strict-args-"));
test.after(() => rmSync(home, { recursive: true, force: true }));

function cli(args, { entry = CLI, home: cliHome = home } = {}) {
  const r = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: cliHome,
      USERPROFILE: cliHome,
      APPDATA: join(cliHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(cliHome, "AppData", "Local"),
      XDG_DATA_HOME: join(cliHome, ".local", "share"),
      NO_COLOR: "1",
    },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// Each failing case also limits the pass to one provider of the synthetic
// home, so even a regression cannot touch more than that.
for (const args of [
  ["--delete=false", "--dry-run", "--provider", "codex"],
  ["--dryrun", "--provider", "codex"],
  ["--dry_run", "--provider", "codex"],
  ["run", "--dryrun", "--provider", "codex"],
  ["--max-deletes=", "--dry-run", "--provider", "codex"],
  ["--retention-days=", "--dry-run", "--provider", "codex"],
  ["--provider=", "--dry-run"],
]) {
  test(`run rejects ${args.join(" ")} with exit 2`, () => {
    const r = cli(args);
    assert.equal(r.code, 2, `stdout was:\n${r.out}`);
    assert.equal(r.out, "", "nothing may run before the parse error");
  });
}

test("run still accepts the flags the scheduler registers", () => {
  const r = cli(["run", "--dry-run", "--retention-days", "60", "--provider", "codex", "--max-deletes", "0"]);
  assert.equal(r.code, 0, r.err);
});

test("install parsing rejects --delete=false and unknown flags", () => {
  assert.equal(typeof parseInstallArgs, "function");
  assert.throws(() => parseInstallArgs(["--delete=false"]), { code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" });
  assert.throws(() => parseInstallArgs(["--yess"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
  assert.equal(parseInstallArgs(["--delete"]).values.delete, true);
  assert.equal(parseInstallArgs([]).values.delete, false);
});

test("uninstall parsing rejects --purge=false and unknown flags", () => {
  assert.equal(typeof parseUninstallArgs, "function");
  assert.throws(() => parseUninstallArgs(["--purge=false"]), { code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" });
  assert.throws(() => parseUninstallArgs(["--purg"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
  assert.equal(parseUninstallArgs(["--purge"]).values.purge, true);
});

for (const args of [
  ["quarantine", "prune", "--dryrun"],
  ["quarantine", "restore", "2026-07-10", "--dryrun"],
  ["quarantine", "restore", "2026-07-10", "--force=false"],
  ["quarantine", "restore", "2026-07-10", "2026-07-11"],
  ["quarantine", "prune", "2026-07-10"],
  ["quarantine", "prune", "--provider", "codex"],
  ["list", "--jsn"],
  ["list", "--json=false"],
  ["status", "--jsn"],
  ["doctor", "--fix"],
  ["init", "--force"],
]) {
  test(`${args.join(" ")} is rejected with exit 2`, () => {
    const r = cli(args);
    assert.equal(r.code, 2, `stdout was:\n${r.out}`);
  });
}

// `npx` and `bunx` start `node_modules/.bin/ai-log-clean`, which is a symlink
// to src/cli.mjs on macOS and Linux, so `process.argv[1]` is not the real path
// of the module there.
test("the CLI runs when started through a linked directory", () => {
  const linked = join(home, "linked-src");
  symlinkSync(dirname(CLI), linked, process.platform === "win32" ? "junction" : "dir");
  const r = cli(["--help"], { entry: join(linked, "cli.mjs") });
  assert.equal(r.code, 0);
  assert.match(r.out, /Usage:/);
});

test("the CLI runs when started through a symlinked bin file (npx on macOS / Linux)", (t) => {
  const bin = join(home, "ai-log-clean");
  try {
    symlinkSync(CLI, bin, "file");
  } catch (err) {
    if (process.platform === "win32" && err.code === "EPERM") {
      t.skip("creating a file symlink needs a privilege on this Windows");
      return;
    }
    throw err;
  }
  const help = cli(["--help"], { entry: bin });
  assert.equal(help.code, 0);
  assert.match(help.out, /Usage:/);
  const dry = cli(["--dry-run"], { entry: bin });
  assert.equal(dry.code, 0);
  assert.match(dry.out, /No files touched/);
});

test("importing cli.mjs does not run the CLI", () => {
  const importer = join(home, "importer.mjs");
  writeFileSync(importer, `await import(${JSON.stringify(new URL("../src/cli.mjs", import.meta.url).href)});\n`);
  const r = cli(["--help"], { entry: importer });
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
});

test("the run shorthand reports a bad config.toml as one line, not a stack trace", () => {
  const badHome = join(home, "bad-config-home");
  mkdirSync(join(badHome, ".ai-log-clean"), { recursive: true });
  writeFileSync(join(badHome, ".ai-log-clean", "config.toml"), "[defaults]\nretention_days = abc\n");
  const r = cli(["--dry-run"], { home: badHome });
  assert.equal(r.code, 1);
  assert.match(r.err, /^ai-log-clean run failed: invalid config\.toml .*line 2/);
  assert.doesNotMatch(r.err, /\n\s+at /);
});

test("an unknown subcommand is named", () => {
  const r = cli(["quarantin", "list"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown subcommand: "quarantin"/);
  assert.equal(r.out, "");
});

// Not through the CLI: a regression would pause the real scheduled job.
for (const name of ["disable", "enable"]) {
  test(`${name} --dry-run is refused before the scheduler is asked`, async (t) => {
    const calls = [];
    for (const os of ["windows", "macos", "linux"]) {
      const { deps } = await import(`../src/scheduler/${os}.mjs`);
      t.mock.method(deps, "runCommand", async (cmd) => {
        calls.push(cmd);
        return { code: 0, stdout: "", stderr: "" };
      });
    }
    let err = "";
    t.mock.method(process.stderr, "write", (s) => {
      err += s;
      return true;
    });
    const { run } = await import(`../src/commands/${name}.mjs`);
    const code = await run(["--dry-run"]);
    t.mock.restoreAll();
    assert.equal(code, 2);
    assert.match(err, /--dry-run/);
    assert.deepEqual(calls, []);
  });
}

/** A synthetic home with `count` 90-day-old logs for codex and for copilot. */
function homeWithOldLogs(name, count) {
  const h = join(home, name);
  const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  for (const [dir, prefix, ext] of [
    [join(h, ".codex", "sessions"), "rollout-", ".jsonl"],
    [join(h, ".copilot", "logs"), "process-", ".log"],
  ]) {
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      writeFileSync(join(dir, `${prefix}${i}${ext}`), "synthetic");
      utimesSync(join(dir, `${prefix}${i}${ext}`), old, old);
    }
  }
  return h;
}

test("run --dry-run --max-deletes: the cap spans all providers", () => {
  const h = homeWithOldLogs("cap-home", 2);
  const capped = (n) => JSON.parse(cli(["--dry-run", "--json", "--max-deletes", n], { home: h }).out).totals;
  assert.deepEqual(capped("3"), { files: 4, bytes: 36, capped: true });
  assert.deepEqual(capped("4"), { files: 4, bytes: 36, capped: false });
});

test("run names a misspelled provider section, which leaves the provider enabled", () => {
  const h = homeWithOldLogs("typo-home", 1);
  mkdirSync(join(h, ".ai-log-clean"));
  writeFileSync(
    join(h, ".ai-log-clean", "config.toml"),
    "retention_days = 365\n[providers.co-pilot]\nenabled = false\n[providers.codex]\nretention = 365\n",
  );
  const r = cli(["--dry-run"], { home: h });
  assert.equal(r.code, 0);
  assert.match(r.err, /config\.toml: ignored line 1: retention_days \(not under a \[section\]\)/);
  assert.match(r.err, /config\.toml: ignored line 2: \[providers\.co-pilot\]/);
  assert.match(r.err, /config\.toml: ignored line 5: retention in \[providers\.codex\]/);
  const doctor = cli(["doctor"], { home: h });
  assert.match(doctor.out, /Config\s+--\s+ignored line 1: .*line 2: \[providers\.co-pilot\]/);
});

test("quarantine restore: names an unknown date, and says how to keep old logs longer", () => {
  const h = homeWithOldLogs("restore-home", 1);
  const none = cli(["quarantine", "restore", "2026-07-10"], { home: h });
  assert.equal(none.code, 1);
  assert.match(none.err, /no quarantine batch for 2026-07-10; .*quarantine list/);

  const log = join(h, ".codex", "sessions", "rollout-0.jsonl");
  assert.equal(cli(["run", "--provider", "codex"], { home: h }).code, 0);
  assert.equal(existsSync(log), false);
  const date = cli(["quarantine", "list"], { home: h }).out.slice(0, 10);
  const plan = cli(["quarantine", "restore", date, "--dry-run"], { home: h });
  assert.equal(plan.code, 0, plan.err);
  assert.match(plan.out, /^Would restore 1 file/);
  assert.doesNotMatch(plan.out, /Restored logs/, "a dry run restored nothing");
  const back = cli(["quarantine", "restore", date], { home: h });
  assert.equal(back.code, 0, back.err);
  assert.equal(existsSync(log), true);
  assert.match(back.out, /not cleaned for 30 days .*cleaned like any other log/);

  // A job installed with --retention-days ignores [defaults], so raising the
  // value there is not enough and the message has to say so.
  assert.match(back.out, /installed with --retention-days.*re-run install without/);
  assert.equal(cli(["run", "--provider", "codex", "--retention-days", "60"], { home: h }).code, 0);
  assert.equal(existsSync(log), true, "kept for 30 days whatever the retention");
  rmSync(join(h, ".ai-log-clean", "restored"), { recursive: true }); // as after 30 days
  writeFileSync(join(h, ".ai-log-clean", "config.toml"), "[defaults]\nretention_days = 36500\n");
  assert.equal(cli(["run", "--provider", "codex"], { home: h }).code, 0);
  assert.equal(existsSync(log), true, "a job without a pinned value follows config.toml");
  assert.equal(cli(["run", "--provider", "codex", "--retention-days", "60"], { home: h }).code, 0);
  assert.equal(existsSync(log), false, "a pinned value wins over config.toml");
});

test("quarantine restores a Copilot session's process log inside that session", () => {
  const h = homeWithOldLogs("copilot-restore", 1);
  const session = join(h, ".copilot", "session-state", "example");
  mkdirSync(session, { recursive: true });
  const log = join(session, "process-0.log");
  writeFileSync(log, "synthetic session");
  const old = new Date("2020-01-01T00:00:00Z");
  utimesSync(log, old, old);
  assert.equal(cli(["run", "--provider", "copilot"], { home: h }).code, 0);
  assert.ok(!existsSync(log));
  const date = cli(["quarantine", "list"], { home: h }).out.slice(0, 10);
  assert.equal(cli(["quarantine", "restore", date], { home: h }).code, 0);
  assert.ok(existsSync(log));
  assert.ok(existsSync(join(h, ".copilot", "logs", "process-0.log")));
});

test("quarantine keeps separate Copilot roots even with identical relative paths", () => {
  const h = join(home, "copilot-both");
  const files = ["logs", "session-state"].map(root => join(h, ".copilot", root, "example", "process-1.log"));
  const old = new Date("2020-01-01T00:00:00Z");
  for (const [i, file] of files.entries()) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "original " + i);
    utimesSync(file, old, old);
  }
  assert.equal(cli(["run", "--provider", "copilot"], { home: h }).code, 0);
  for (const file of files) assert.ok(!existsSync(file));
  const list = cli(["quarantine", "list"], { home: h }).out;
  assert.equal(list.match(/copilot/g)?.length, 1);
  const args = ["quarantine", "restore", list.slice(0, 10), "--provider", "copilot"];
  assert.match(cli([...args, "--dry-run"], { home: h }).out, /Would restore 2 file/);
  assert.equal(cli(args, { home: h }).code, 0);
  for (const [i, file] of files.entries()) assert.equal(readFileSync(file, "utf8"), "original " + i);
});

test("quarantine leaves an ambiguous legacy Copilot log in place", () => {
  const h = join(home, "copilot-legacy");
  const file = join(h, ".ai-log-clean", "quarantine", "2026-01-01", "copilot", "example", "process-0.log");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "legacy");
  mkdirSync(join(h, ".copilot", "logs", "example"), { recursive: true });
  for (const option of ["--dry-run", "--force"]) {
    const result = cli(["quarantine", "restore", "2026-01-01", option], { home: h });
    assert.equal(result.code, 1);
    assert.match(result.out, /ambiguous-copilot-root/);
    assert.equal(readFileSync(file, "utf8"), "legacy");
  }
});

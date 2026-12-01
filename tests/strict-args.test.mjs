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
import { mkdtempSync, rmSync } from "node:fs";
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

function cli(args) {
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
]) {
  test(`${args.join(" ")} is rejected with exit 2`, () => {
    const r = cli(args);
    assert.equal(r.code, 2, `stdout was:\n${r.out}`);
  });
}

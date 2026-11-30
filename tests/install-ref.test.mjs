/**
 * `install --ref <commit>` pins the scheduled job to one commit, so a bad
 * commit on `main` does not reach that user's daily run. Without `--ref` the
 * job keeps following the `main` HEAD (push = ship). The value is a 7-40
 * digit hex commit id; anything else is refused before the job is written.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as common from "../src/scheduler/common.mjs";
import * as installCmd from "../src/commands/install.mjs";
import * as windows from "../src/scheduler/windows.mjs";

const SHA7 = "0a1b2c3";
const SHA40 = "0123456789abcdef0123456789abcdef01234567";

test("normalizeRef: accepts 7-40 hex digits and lowercases them", () => {
  assert.equal(common.normalizeRef(undefined), undefined);
  assert.equal(common.normalizeRef(SHA7), SHA7);
  assert.equal(common.normalizeRef(SHA40), SHA40);
  assert.equal(common.normalizeRef("ABCDEF0"), "abcdef0");
});

test("normalizeRef: refuses anything that is not a 7-40 digit hex commit id", () => {
  for (const bad of [
    "",
    "abc123", // 6 digits
    `${SHA40}0`, // 41 digits
    "main",
    "v1.0.0",
    "refs/heads/main",
    "0a1b2c3g",
    " 0a1b2c3",
    "0a1b2c3 ",
    "0a1b2c3\n",
    "0a1b2c3; rm -rf ~",
    "0a1b2c3' --delete '",
    "0a1b2c3#main",
    "-0a1b2c3",
  ]) {
    assert.throws(() => common.normalizeRef(bad), /--ref/, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("buildNpxRunArgs: no ref keeps the unpinned spec", () => {
  assert.deepEqual(common.buildNpxRunArgs({}), ["-y", common.GITHUB_SPEC, "run"]);
});

test("buildNpxRunArgs: a ref pins the spec to that commit", () => {
  assert.deepEqual(common.buildNpxRunArgs({ ref: SHA7, retentionDays: 30, delete: true }), [
    "-y",
    `${common.GITHUB_SPEC}#${SHA7}`,
    "run",
    "--retention-days",
    "30",
    "--delete",
  ]);
});

test("buildNpxRunArgs: refuses a bad ref even if a caller skipped install's check", () => {
  assert.throws(() => common.buildNpxRunArgs({ ref: "main" }), /--ref/);
  assert.throws(() => common.buildNpxRunArgs({ ref: "0a1b2c3' --delete '" }), /--ref/);
});

test("every scheduler artifact carries the pinned spec", () => {
  const pinned = `${common.GITHUB_SPEC}#${SHA40}`;
  const ps1 = common.buildWindowsRunPs1({ npxPath: "C:\\synthetic\\npx.cmd", ref: SHA40 });
  assert.ok(ps1.includes(`'${pinned}'`), "run.ps1 should pass the pinned spec");
  const plist = common.buildLaunchAgentPlist({
    label: "com.ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    at: "12:00",
    logPath: "/synthetic/cleanup.log",
    ref: SHA40,
  });
  assert.ok(plist.includes(`<string>${pinned}</string>`), "plist should pass the pinned spec");
  const { service } = common.buildSystemdUnits({
    unitName: "ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    at: "12:00",
    ref: SHA40,
  });
  assert.ok(service.includes(pinned), "systemd unit should pass the pinned spec");
});

test("scheduler artifacts without a ref do not pin a commit", () => {
  const ps1 = common.buildWindowsRunPs1({ npxPath: "C:\\synthetic\\npx.cmd" });
  assert.ok(ps1.includes(`'${common.GITHUB_SPEC}'`));
  assert.equal(/ai-log-clean#/.test(ps1), false);
  const plist = common.buildLaunchAgentPlist({
    label: "com.ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    at: "12:00",
    logPath: "/synthetic/cleanup.log",
  });
  assert.equal(/ai-log-clean#/.test(plist), false);
  const { service } = common.buildSystemdUnits({ unitName: "ai-log-clean", npxPath: "/synthetic/bin/npx", at: "12:00" });
  assert.equal(/ai-log-clean#/.test(service), false);
});

test("install: --ref is an optional string option with no default", () => {
  assert.equal(installCmd.parseInstallArgs([]).values.ref, undefined);
  assert.equal(installCmd.parseInstallArgs(["--ref", SHA7]).values.ref, SHA7);
  assert.throws(() => installCmd.parseInstallArgs(["--ref"]));
});

test("install: a bad --ref exits 2 before anything is registered", async () => {
  const originalWrite = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  let code;
  try {
    code = await installCmd.run(["--ref", "main", "--yes"]);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(code, 2);
  assert.match(stderr, /--ref/);
});

test("windows install writes the pinned spec into run.ps1", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "alc-ref-"));
  const saved = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = base;
  t.after(async () => {
    if (saved === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved;
    await rm(base, { recursive: true, force: true });
  });
  t.mock.method(windows.deps, "resolveNpxPath", async () => "C:\\synthetic\\npx.cmd");
  t.mock.method(windows.deps, "runCommand", async () => ({ code: 0, stdout: "", stderr: "" }));

  await windows.install({ at: "12:00", delete: false, ref: SHA7 });

  const text = await windows.readRegisteredJob();
  assert.ok(text.includes(`'${common.GITHUB_SPEC}#${SHA7}'`));
});

test("install success message says when the job is pinned", () => {
  const pinned = installCmd.formatInstallSuccess({ at: "12:00", retentionDays: 60, ref: SHA7 });
  assert.match(pinned, new RegExp(`pinned to ${SHA7}`));
  const unpinned = installCmd.formatInstallSuccess({ at: "12:00", retentionDays: 60 });
  assert.equal(/pinned to/.test(unpinned), false);
});

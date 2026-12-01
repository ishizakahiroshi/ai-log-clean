/**
 * install must not bake a retention into the daily job unless the user asked
 * for one: otherwise `[defaults] retention_days` in config.toml is silently
 * overridden by `run --retention-days 60` every day.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import * as common from "../src/scheduler/common.mjs";
import * as installCmd from "../src/commands/install.mjs";
import * as doctor from "../src/commands/doctor.mjs";
import { defaultConfig } from "../src/config.mjs";

test("buildNpxRunArgs: no --retention-days unless one is given", () => {
  assert.deepEqual(common.buildNpxRunArgs({}), ["-y", common.GITHUB_SPEC, "run"]);
  assert.deepEqual(common.buildNpxRunArgs({ delete: true }), ["-y", common.GITHUB_SPEC, "run", "--delete"]);
  assert.deepEqual(common.buildNpxRunArgs({ retentionDays: 30 }), [
    "-y",
    common.GITHUB_SPEC,
    "run",
    "--retention-days",
    "30",
  ]);
});

test("scheduler artifacts omit --retention-days when install had none", () => {
  const ps1 = common.buildWindowsRunPs1({ npxPath: "C:\\synthetic\\npx.cmd", delete: false });
  assert.equal(/--retention-days/.test(ps1), false);
  const plist = common.buildLaunchAgentPlist({
    label: "com.ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    delete: false,
    at: "12:00",
    logPath: "/synthetic/cleanup.log",
  });
  assert.equal(/--retention-days/.test(plist), false);
  const { service } = common.buildSystemdUnits({
    unitName: "ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    delete: false,
    at: "12:00",
  });
  assert.equal(/--retention-days/.test(service), false);
});

test("jobPinnedRetention reads the value back from every scheduler artifact", () => {
  const ps1 = common.buildWindowsRunPs1({ npxPath: "C:\\synthetic\\npx.cmd", retentionDays: 60 });
  assert.equal(common.jobPinnedRetention(ps1), 60);
  const plist = common.buildLaunchAgentPlist({
    label: "com.ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    retentionDays: 90,
    at: "12:00",
    logPath: "/synthetic/cleanup.log",
  });
  assert.equal(common.jobPinnedRetention(plist), 90);
  const { service } = common.buildSystemdUnits({
    unitName: "ai-log-clean",
    npxPath: "/synthetic/bin/npx",
    retentionDays: 45,
    at: "12:00",
  });
  assert.equal(common.jobPinnedRetention(service), 45);
  assert.equal(common.jobPinnedRetention(common.buildWindowsRunPs1({ npxPath: "C:\\synthetic\\npx.cmd" })), null);
  assert.equal(common.jobPinnedRetention(null), null);
});

test("install: --retention-days has no default", () => {
  assert.equal(installCmd.parseInstallArgs([]).values["retention-days"], undefined);
  assert.equal(installCmd.parseInstallArgs(["--retention-days", "90"]).values["retention-days"], "90");
});

test("install: job retention only when given; Claude comparison follows config", () => {
  const cfg = defaultConfig();
  cfg.defaults.retentionDays = 180;
  assert.deepEqual(installCmd.planInstallRetention({ flag: undefined, cfg }), {
    jobRetentionDays: undefined,
    claudeRetentionDays: 180,
  });
  cfg.providers.claude_code.retentionDays = 45;
  assert.deepEqual(installCmd.planInstallRetention({ flag: undefined, cfg }), {
    jobRetentionDays: undefined,
    claudeRetentionDays: 45,
  });
  assert.deepEqual(installCmd.planInstallRetention({ flag: "90", cfg: defaultConfig() }), {
    jobRetentionDays: 90,
    claudeRetentionDays: 90,
  });
  assert.throws(() => installCmd.planInstallRetention({ flag: "0", cfg: defaultConfig() }));
  assert.throws(() => installCmd.planInstallRetention({ flag: "", cfg: defaultConfig() }));
});

test("doctor: flags a registered job that pins --retention-days", () => {
  const pinned = doctor.checkJobRetention({
    installed: true,
    jobText: '& "C:\\synthetic\\npx.cmd" -y github:ishizakahiroshi/ai-log-clean run --retention-days 60',
    configRetentionDays: 180,
  });
  assert.ok(pinned);
  assert.equal(pinned.label, "Job");
  assert.match(pinned.detail, /--retention-days 60/);
  assert.match(pinned.detail, /re-run install/);

  assert.equal(
    doctor.checkJobRetention({
      installed: true,
      jobText: '& "C:\\synthetic\\npx.cmd" -y github:ishizakahiroshi/ai-log-clean run',
      configRetentionDays: 180,
    }),
    null,
  );
  assert.equal(doctor.checkJobRetention({ installed: false, jobText: null, configRetentionDays: 60 }), null);
});

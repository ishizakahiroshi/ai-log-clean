/**
 * Linux `disable` must drop the timer's enable mark, not just stop it, and
 * `status` must report the enable mark rather than "currently running".
 * systemctl is replaced by a recorder; no real systemd is touched.
 * Run: node --test tests/linux-disable.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as linux from "../src/scheduler/linux.mjs";
import * as macos from "../src/scheduler/macos.mjs";

function recordSystemctl(t, answers = {}) {
  const calls = [];
  t.mock.method(linux.deps, "runCommand", async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const key = args.slice(1, 2).join(" ");
    const a = answers[key] ?? { code: 0, stdout: "", stderr: "" };
    return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
  });
  return calls;
}

async function withFakeHome(t) {
  const home = await mkdtemp(join(tmpdir(), "alc-linux-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(home, { recursive: true, force: true });
  });
  const unitDir = join(home, ".config", "systemd", "user");
  await mkdir(unitDir, { recursive: true });
  await writeFile(join(unitDir, `${linux.UNIT_NAME}.timer`), "[Timer]\n");
  await writeFile(join(unitDir, `${linux.UNIT_NAME}.service`), "[Service]\n");
  return home;
}

test("linux disable: disables the timer (enable mark removed), not only stop", async (t) => {
  const calls = recordSystemctl(t);
  await linux.disable();
  assert.deepEqual(calls, [`systemctl --user disable --now ${linux.UNIT_NAME}.timer`]);
});

test("linux enable: restores the enable mark with enable --now (no bare start)", async (t) => {
  const calls = recordSystemctl(t);
  await linux.enable();
  assert.deepEqual(calls, [`systemctl --user enable --now ${linux.UNIT_NAME}.timer`]);
});

test("linux enable: failure is reported", async (t) => {
  recordSystemctl(t, { enable: { code: 1, stderr: "synthetic failure" } });
  await assert.rejects(() => linux.enable(), /synthetic failure/);
});

test("linux status: a running timer without the enable mark is not 'enabled'", async (t) => {
  await withFakeHome(t);
  recordSystemctl(t, {
    "is-active": { stdout: "active\n" },
    "is-enabled": { stdout: "disabled\n" },
  });
  const s = await linux.status();
  assert.equal(s.installed, true);
  assert.equal(s.enabled, false);
});

test("linux status: enable mark present → enabled", async (t) => {
  await withFakeHome(t);
  recordSystemctl(t, {
    "is-active": { stdout: "inactive\n" },
    "is-enabled": { stdout: "enabled\n" },
  });
  const s = await linux.status();
  assert.equal(s.enabled, true);
});

test("linux status: Next / Last are read from systemctl's local wall-clock form", async (t) => {
  await withFakeHome(t);
  recordSystemctl(t, {
    show: {
      stdout:
        "NextElapseUSecRealtime=Thu 2026-12-24 12:00:00 JST\nLastTriggerUSec=Wed 2026-12-23 12:00:07 +08\nActiveState=active\n",
    },
  });
  const s = await linux.status();
  assert.equal(s.nextRun?.getTime(), new Date(2026, 11, 24, 12, 0, 0).getTime());
  assert.equal(s.lastRun?.getTime(), new Date(2026, 11, 23, 12, 0, 7).getTime());
});

test("linux install without systemd: says what to do and leaves no unit files", async (t) => {
  const home = await withFakeHome(t);
  t.mock.method(linux.deps, "runCommand", async () => {
    throw Object.assign(new Error("spawn systemctl ENOENT"), { code: "ENOENT" });
  });
  await assert.rejects(() => linux.install({ at: "12:00" }), /systemctl not found.*cron/s);
  assert.deepEqual(await readdir(join(home, ".config", "systemd", "user")), []);
  assert.deepEqual(await linux.status(), { installed: false, enabled: false });
});

/**
 * Minimal launchd model: `disable` marks only, `bootout` unloads, `bootstrap`
 * loads unless marked disabled, `print` succeeds while loaded.
 */
async function fakeLaunchd(t, { loaded = true, marked = false } = {}) {
  const home = await withFakeHome(t);
  await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
  await writeFile(join(home, "Library", "LaunchAgents", `${macos.LABEL}.plist`), "<plist/>");
  const state = { loaded, marked };
  t.mock.method(macos.deps, "runCommand", async (cmd, args) => {
    assert.equal(cmd, "launchctl");
    const reply = (code, stdout = "") => ({ code, stdout, stderr: code === 0 ? "" : `synthetic ${args[0]} failure` });
    switch (args[0]) {
      case "disable": state.marked = true; return reply(0);
      case "enable": state.marked = false; return reply(0);
      case "bootout": { const was = state.loaded; state.loaded = false; return reply(was ? 0 : 3); }
      case "bootstrap": if (state.marked) return reply(5); state.loaded = true; return reply(0);
      case "print": return reply(state.loaded ? 0 : 113, "state = not running\nruns = 0\n");
      case "print-disabled": return reply(0, `disabled services = {\n\t"${macos.LABEL}" => ${state.marked ? "disabled" : "enabled"}\n}\n`);
      default: return reply(1);
    }
  });
  return state;
}

test("macos disable: unloads the job as well, so today's run does not fire", async (t) => {
  const state = await fakeLaunchd(t);
  assert.equal((await macos.status()).enabled, true);
  await macos.disable();
  assert.deepEqual(state, { loaded: false, marked: true });
  assert.equal((await macos.status()).enabled, false);
});

test("macos enable: loads the job again after disable", async (t) => {
  const state = await fakeLaunchd(t, { loaded: false, marked: true });
  await macos.enable();
  assert.deepEqual(state, { loaded: true, marked: false });
  assert.equal((await macos.status()).enabled, true);
});

test("macos status: a job that is loaded but marked disabled is not 'enabled'", async (t) => {
  await fakeLaunchd(t, { loaded: true, marked: true });
  assert.equal((await macos.status()).enabled, false);
});

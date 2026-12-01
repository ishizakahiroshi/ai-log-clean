/**
 * Linux `disable` must drop the timer's enable mark, not just stop it, and
 * `status` must report the enable mark rather than "currently running".
 * systemctl is replaced by a recorder; no real systemd is touched.
 * Run: node --test tests/linux-disable.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as linux from "../src/scheduler/linux.mjs";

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

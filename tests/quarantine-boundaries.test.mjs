import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, isAbsolute, basename } from "node:path";
import {
  restoreFromQuarantine, formatRestoreReport, listQuarantineBatches,
} from "../src/commands/quarantine.mjs";
import { moveToQuarantine } from "../src/utils/fs.mjs";

const date = "2026-07-10";
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function removeFixtureRoot(root) {
  const target = resolve(root);
  const rel = relative(resolve(tmpdir()), target);
  assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel));
  assert.ok(basename(target).startsWith("alc-restore-boundary-"));
  async function unlinkJunctions(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if ((await fs.lstat(path)).isSymbolicLink()) await fs.unlink(path);
      else if (entry.isDirectory()) await unlinkJunctions(path);
    }
  }
  await unlinkJunctions(target);
  await fs.rm(target, { recursive: true, force: true });
}

async function fixture(t, rel = "session.jsonl") {
  const root = await fs.mkdtemp(join(tmpdir(), "alc-restore-boundary-"));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeFixtureRoot(root);
  });
  const quarantineRoot = join(root, "fake-home", ".ai-log-clean", "quarantine");
  const source = join(quarantineRoot, date, "codex", rel);
  await fs.mkdir(dirname(source), { recursive: true });
  await fs.writeFile(source, "synthetic archived log");
  const providerRoot = join(root, "fake-home", "sessions");
  const outside = join(root, "outside-provider");
  await fs.mkdir(outside);
  const sentinel = join(outside, "sentinel.txt");
  await fs.writeFile(sentinel, "synthetic unrelated data");
  const sentinelHash = hash(await fs.readFile(sentinel));
  return {
    root, source, providerRoot, outside, sentinel, sentinelHash,
    opts: { date, quarantineRoot, providerRoots: { codex: providerRoot } },
  };
}

for (const mode of ["normal", "force", "dry-run"]) {
  test(`restore refuses a destination ancestor junction (${mode})`, async (t) => {
    const f = await fixture(t, join("redirect", "session.jsonl"));
    await fs.mkdir(f.providerRoot);
    await fs.symlink(f.outside, join(f.providerRoot, "redirect"), process.platform === "win32" ? "junction" : "dir");
    const result = await restoreFromQuarantine({ ...f.opts, force: mode === "force", dryRun: mode === "dry-run" });
    assert.equal(result.failed, 1);
    assert.equal(result.restored, 0);
    assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
    assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
    await assert.rejects(fs.stat(join(f.outside, "session.jsonl")), { code: "ENOENT" });
  });
}

test("restore reports a destination ancestor junction as a linked path", async (t) => {
  const f = await fixture(t, join("redirect", "session.jsonl"));
  await fs.mkdir(f.providerRoot);
  await fs.symlink(f.outside, join(f.providerRoot, "redirect"), process.platform === "win32" ? "junction" : "dir");
  const result = await restoreFromQuarantine(f.opts);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.reasons, { "linked-path": 1 });
  assert.match(formatRestoreReport(result), /failed 1 \(linked-path 1\)/);
});

// archive moves through a provider root that the user relocated with a
// junction / symlink, so restore must be able to put it back the same way.
test("restore follows a provider root that is itself a junction", async (t) => {
  const f = await fixture(t);
  await fs.symlink(f.outside, f.providerRoot, process.platform === "win32" ? "junction" : "dir");
  const result = await restoreFromQuarantine(f.opts);
  assert.equal(result.failed, 0);
  assert.equal(result.restored, 1);
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
  assert.equal(await fs.readFile(join(f.outside, "session.jsonl"), "utf8"), "synthetic archived log");
  await assert.rejects(fs.stat(f.source), { code: "ENOENT" });
});

for (const force of [false, true]) {
  test(`failed cross-device copy preserves source and destination (force=${force})`, async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.providerRoot);
    const dest = join(f.providerRoot, "session.jsonl");
    if (force) await fs.writeFile(dest, "existing synthetic log");
    const rename = fs.rename;
    const link = fs.link;
    let copied = false;
    t.mock.method(fs, "link", async (from, to) => {
      if (from === f.source) throw Object.assign(new Error("synthetic cross-device link"), { code: "EXDEV" });
      return link(from, to);
    });
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === f.source) throw Object.assign(new Error("synthetic cross-device move"), { code: "EXDEV" });
      return rename(from, to);
    });
    t.mock.method(fs, "cp", async (_source, target) => {
      copied = true;
      await fs.writeFile(target, "synthetic partial copy");
      throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const result = await restoreFromQuarantine({ ...f.opts, force });
    assert.equal(copied, true, "EXDEV copy branch must actually execute");
    assert.equal(result.failed, 1);
    assert.equal(result.restored, 0);
    assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
    if (force) assert.equal(await fs.readFile(dest, "utf8"), "existing synthetic log");
    else await assert.rejects(fs.stat(dest), { code: "ENOENT" });
    assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
    assert.deepEqual((await fs.readdir(f.providerRoot)).sort(), force ? ["session.jsonl"] : []);
  });
}

for (const force of [false, true]) {
  test(`completed cross-device restore installs full content (force=${force})`, async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.providerRoot);
    const dest = join(f.providerRoot, "session.jsonl");
    if (force) await fs.writeFile(dest, "existing synthetic log");
    const rename = fs.rename;
    const link = fs.link;
    let crossedDevice = false;
    t.mock.method(fs, "link", async (from, to) => {
      if (from === f.source) {
        crossedDevice = true;
        throw Object.assign(new Error("synthetic cross-device link"), { code: "EXDEV" });
      }
      return link(from, to);
    });
    t.mock.method(fs, "rename", async (from, to) => {
      if (from === f.source) {
        crossedDevice = true;
        throw Object.assign(new Error("synthetic cross-device move"), { code: "EXDEV" });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const result = await restoreFromQuarantine({ ...f.opts, force });
    assert.equal(crossedDevice, true);
    assert.equal(result.restored, 1);
    assert.equal(result.failed, 0);
    assert.equal(await fs.readFile(dest, "utf8"), "synthetic archived log");
    await assert.rejects(fs.stat(f.source), { code: "ENOENT" });
    assert.deepEqual(await fs.readdir(f.providerRoot), ["session.jsonl"]);
    assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
  });
}

for (const crossDevice of [false, true]) {
  test(`no-force restore never overwrites a late destination (cross-device=${crossDevice})`, async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.providerRoot);
    const dest = join(f.providerRoot, "session.jsonl");
    const link = fs.link;
    let injected = false;
    t.mock.method(fs, "link", async (from, to) => {
      if (crossDevice && from === f.source) {
        throw Object.assign(new Error("synthetic cross-device link"), { code: "EXDEV" });
      }
      if (to === dest) {
        injected = true;
        await fs.writeFile(dest, "synthetic concurrent destination");
      }
      return link(from, to);
    });
    syncBuiltinESMExports();
    const result = await restoreFromQuarantine(f.opts);
    assert.equal(injected, true, "the atomic installation must actually face the race");
    assert.equal(result.restored, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.skipped, 1);
    assert.equal(await fs.readFile(dest, "utf8"), "synthetic concurrent destination");
    assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
    assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
    assert.deepEqual(await fs.readdir(f.providerRoot), ["session.jsonl"]);
  });
}

test("failed cross-device final rename restores the previous forced target", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.providerRoot);
  const dest = join(f.providerRoot, "session.jsonl");
  await fs.writeFile(dest, "existing synthetic log");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from === f.source) throw Object.assign(new Error("synthetic cross-device move"), { code: "EXDEV" });
    if (from.includes(".alc-restore-") && to === dest) {
      throw Object.assign(new Error("synthetic install failure"), { code: "EACCES" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = await restoreFromQuarantine({ ...f.opts, force: true });
  assert.equal(result.failed, 1);
  assert.equal(await fs.readFile(dest, "utf8"), "existing synthetic log");
  assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
  assert.deepEqual(await fs.readdir(f.providerRoot), ["session.jsonl"]);
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
});

test("restore follows a linked ancestor above the provider root", async (t) => {
  const f = await fixture(t);
  const link = join(f.root, "redirect-parent");
  await fs.symlink(f.outside, link, process.platform === "win32" ? "junction" : "dir");
  const result = await restoreFromQuarantine({ ...f.opts, providerRoots: { codex: join(link, "sessions") } });
  assert.equal(result.failed, 0);
  assert.equal(result.restored, 1);
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
  assert.equal(
    await fs.readFile(join(f.outside, "sessions", "session.jsonl"), "utf8"),
    "synthetic archived log",
  );
});

test("forced restore replaces a destination directory only within the provider", async (t) => {
  const f = await fixture(t);
  const dest = join(f.providerRoot, "session.jsonl");
  await fs.mkdir(dest, { recursive: true });
  await fs.writeFile(join(dest, "previous.txt"), "synthetic previous directory");
  const result = await restoreFromQuarantine({ ...f.opts, force: true });
  assert.equal(result.restored, 1);
  assert.equal(result.failed, 0);
  assert.equal(await fs.readFile(dest, "utf8"), "synthetic archived log");
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
});

test("forced dry-run preserves both colliding files", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.providerRoot);
  const dest = join(f.providerRoot, "session.jsonl");
  await fs.writeFile(dest, "existing synthetic log");
  const result = await restoreFromQuarantine({ ...f.opts, force: true, dryRun: true });
  assert.equal(result.restored, 1);
  assert.equal(await fs.readFile(dest, "utf8"), "existing synthetic log");
  assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
});

for (const failure of ["rename", "copy"]) {
test(`failed forced ${failure} preserves a colliding parent file`, async (t) => {
  const f = await fixture(t, join("blocked", "session.jsonl"));
  await fs.mkdir(f.providerRoot);
  const blocker = join(f.providerRoot, "blocked");
  await fs.writeFile(blocker, "existing synthetic parent file");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from === f.source) throw Object.assign(new Error("synthetic move failure"), { code: failure === "copy" ? "EXDEV" : "EACCES" });
    return rename(from, to);
  });
  if (failure === "copy") {
    t.mock.method(fs, "cp", async (_source, target) => {
      await fs.writeFile(target, "synthetic partial copy");
      throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
    });
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = await restoreFromQuarantine({ ...f.opts, force: true });
  assert.equal(result.failed, 1);
  assert.equal(await fs.readFile(blocker, "utf8"), "existing synthetic parent file");
  assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
  assert.equal(hash(await fs.readFile(f.sentinel)), f.sentinelHash);
});
}

/**
 * A provider session (one file, or a directory of `files`) and an archive step
 * whose rename out of the provider root crosses devices. `copy` (cp and
 * copyFile), `rm`, `readdir` and `rename` (within the quarantine) replace the
 * real call and get it as their last argument.
 */
async function archiveFixture(t, { files, copy, rm, readdir, rename } = {}) {
  const f = await fixture(t);
  const source = join(f.providerRoot, "a", files ? "session" : "live.jsonl");
  await fs.mkdir(dirname(source), { recursive: true });
  if (!files) await fs.writeFile(source, "synthetic session log");
  for (const [name, text] of Object.entries(files ?? {})) {
    await fs.mkdir(dirname(join(source, name)), { recursive: true });
    await fs.writeFile(join(source, name), text);
  }
  const realRename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from === source) {
      throw Object.assign(new Error("synthetic cross-device move"), { code: "EXDEV" });
    }
    return rename ? rename(from, to, realRename) : realRename(from, to);
  });
  for (const [method, replacement] of Object.entries({ cp: copy, copyFile: copy, rm, readdir })) {
    const real = fs[method];
    if (replacement) t.mock.method(fs, method, (...args) => replacement(...args, real));
  }
  syncBuiltinESMExports();
  const day = join(f.opts.quarantineRoot, "2026-07-11");
  const batch = join(day, "codex", "a");
  const archive = (today = "2026-07-11") =>
    moveToQuarantine({
      source,
      sourceRoot: f.providerRoot,
      provider: "codex",
      quarantineRoot: f.opts.quarantineRoot,
      today,
    });
  return { ...f, source, day, batch, archive };
}

test("cross-device archive: a failed copy leaves the source and no partial copy", async (t) => {
  const { source, day, batch, archive } = await archiveFixture(t, {
    copy: async (_source, target) => {
      await fs.writeFile(target, "synthetic part");
      throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
    },
  });
  await assert.rejects(archive(), { code: "ENOSPC" });
  assert.equal(await fs.readFile(source, "utf8"), "synthetic session log");
  assert.deepEqual(await fs.readdir(batch), []);
  assert.deepEqual(await fs.readdir(day), ["codex"]);
});

test("cross-device archive: a source file that cannot be removed does not pile up copies", async (t) => {
  const { source, batch, archive } = await archiveFixture(t, {
    rm: async (path, opts, realRm) => {
      if (path === source) throw Object.assign(new Error("synthetic open file"), { code: "EBUSY" });
      return realRm(path, opts);
    },
  });
  await assert.rejects(archive(), { code: "EBUSY" });
  await assert.rejects(archive(), { code: "EBUSY" });
  assert.equal(await fs.readFile(source, "utf8"), "synthetic session log");
  assert.deepEqual(await fs.readdir(batch), []);
});

test("cross-device archive: the copy keeps the modification time", async (t) => {
  const { source, archive } = await archiveFixture(t);
  const old = new Date("2026-01-02T03:04:05Z");
  await fs.utimes(source, old, old);
  const target = await archive();
  assert.equal(await fs.readFile(target, "utf8"), "synthetic session log");
  assert.equal((await fs.stat(target)).mtime.getTime(), old.getTime());
  await assert.rejects(fs.stat(source), { code: "ENOENT" });
});

test("cross-device archive: a run that loses the race keeps the other run's copy", async (t) => {
  // The other run archives the same session after this run has chosen its
  // target and before it copies, so this copy finds no source any more.
  let other = null;
  const f = await archiveFixture(t, {
    copy: async (from, to, ...rest) => {
      if (other === null) {
        other = "started";
        other = await f.archive();
      }
      return rest.pop()(from, to, ...rest);
    },
  });
  await assert.rejects(f.archive(), { code: "ENOENT" });
  assert.equal(await fs.readFile(other, "utf8"), "synthetic session log");
  assert.deepEqual(await fs.readdir(f.batch), [basename(other)]);
});

test("cross-device archive: a session directory keeps its files, times and earlier copies", async (t) => {
  const f = await fixture(t);
  const source = join(f.providerRoot, "session");
  const log = join(source, "sub", "log.jsonl");
  const old = new Date("2026-01-02T03:04:05Z");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (from !== source) return rename(from, to);
    throw Object.assign(new Error("synthetic cross-device move"), { code: "EXDEV" });
  });
  syncBuiltinESMExports();
  const targets = [];
  for (const text of ["first", "second"]) {
    await fs.mkdir(dirname(log), { recursive: true });
    await fs.writeFile(log, text);
    await fs.utimes(log, old, old);
    targets.push(
      await moveToQuarantine({
        source,
        sourceRoot: f.providerRoot,
        provider: "grok",
        quarantineRoot: f.opts.quarantineRoot,
        today: "2026-07-11",
      }),
    );
    await assert.rejects(fs.stat(source), { code: "ENOENT" });
  }
  assert.deepEqual(targets.map((x) => basename(x)), ["session", "session.2"]);
  for (const [i, text] of ["first", "second"].entries()) {
    const copied = join(targets[i], "sub", "log.jsonl");
    assert.equal(await fs.readFile(copied, "utf8"), text);
    assert.equal((await fs.stat(copied)).mtime.getTime(), old.getTime());
  }
});

test("cross-device archive: a run stopped in the middle of the copy leaves nothing to restore", async (t) => {
  let stopped = false;
  const f = await archiveFixture(t, {
    copy: async (from, to, ...rest) => {
      if (stopped) return rest.pop()(from, to, ...rest);
      await fs.writeFile(to, "synthetic part");
      stopped = true;
      return new Promise(() => {}); // the process is gone: nothing runs after this
    },
  });
  f.archive("2026-07-11");
  while (!stopped) await new Promise((done) => setTimeout(done, 5));
  await f.archive("2026-07-12");

  const batches = await listQuarantineBatches(f.opts);
  assert.deepEqual(
    batches.filter((b) => b.date > date).map((b) => [b.date, b.items]),
    [["2026-07-12", 1], ["2026-07-11", 0]],
  );
  const first = await restoreFromQuarantine({ ...f.opts, date: "2026-07-11" });
  assert.deepEqual([first.restored, first.failed], [0, 0]);
  const second = await restoreFromQuarantine({ ...f.opts, date: "2026-07-12" });
  assert.equal(second.restored, 1);
  assert.equal(await fs.readFile(f.source, "utf8"), "synthetic session log");
});

test("cross-device archive: a directory another run is removing does not take the entry's name", async (t) => {
  // The other run has its full copy and is halfway through removing the
  // directory when this run reads what there is to copy.
  let other = null;
  let otherIsRemoving;
  let finishOther;
  const readSource = async (path, ...rest) => {
    if (path === f.source && other === null) {
      await new Promise((removing) => {
        otherIsRemoving = removing;
        other = "started";
        other = f.archive();
      });
    }
    return rest.pop()(path, ...rest);
  };
  const f = await archiveFixture(t, {
    files: { "a.jsonl": "first", "b.jsonl": "second" },
    readdir: readSource,
    copy: readSource,
    rm: async (path, opts, realRm) => {
      if (path === f.source && !finishOther) {
        await fs.unlink(join(path, "a.jsonl"));
        await new Promise((finish) => {
          finishOther = finish;
          otherIsRemoving();
        });
      }
      return realRm(path, opts);
    },
  });
  await f.archive();
  finishOther();
  const full = await other;
  assert.equal(basename(full), "session");
  assert.equal(await fs.readFile(join(full, "a.jsonl"), "utf8"), "first");
  assert.equal(await fs.readFile(join(full, "b.jsonl"), "utf8"), "second");
});

test("cross-device archive: works without hard links and keeps an earlier copy", async (t) => {
  const f = await archiveFixture(t);
  t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("synthetic exFAT volume"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  assert.equal(basename(await f.archive()), "live.jsonl");
  await fs.writeFile(f.source, "synthetic later log");
  assert.equal(basename(await f.archive()), "live.2.jsonl");
  assert.equal(await fs.readFile(join(f.batch, "live.jsonl"), "utf8"), "synthetic session log");
  assert.equal(await fs.readFile(join(f.batch, "live.2.jsonl"), "utf8"), "synthetic later log");
  assert.deepEqual(await fs.readdir(f.day), ["codex"]);
});

test("cross-device archive: a new directory held for a moment is still put in place", async (t) => {
  let refused = 0;
  const f = await archiveFixture(t, {
    files: { "a.jsonl": "first" },
    rename: async (from, to, realRename) => {
      if (refused++ === 0) throw Object.assign(new Error("synthetic scanner"), { code: "EPERM" });
      return realRename(from, to);
    },
  });
  assert.equal(await fs.readFile(join(await f.archive(), "a.jsonl"), "utf8"), "first");
  assert.equal(refused, 2);
});

test("restore dry-run reports a blocking parent just like restore", async (t) => {
  const f = await fixture(t, join("blocked", "session.jsonl"));
  await fs.mkdir(f.providerRoot);
  const blocker = join(f.providerRoot, "blocked");
  await fs.writeFile(blocker, "existing");
  for (const dryRun of [true, false]) {
    const r = await restoreFromQuarantine({ ...f.opts, dryRun });
    assert.deepEqual([r.restored, r.failed], [0, 1]);
    assert.equal(await fs.readFile(blocker, "utf8"), "existing");
  }
});

test("restore leaves other providers and unfinished copies alone", async (t) => {
  const f = await fixture(t);
  const day = join(f.opts.quarantineRoot, date);
  const untouched = ["grok", ".alc-partial-test"];
  for (const name of untouched) await fs.mkdir(join(day, name));
  await restoreFromQuarantine({ ...f.opts, provider: "codex" });
  assert.deepEqual((await fs.readdir(day)).sort(), untouched.sort());
});

test("restore counts a directory it cannot read and continues", async (t) => {
  const f = await fixture(t, join("busy", "session.jsonl"));
  await fs.writeFile(join(dirname(dirname(f.source)), "other.jsonl"), "other");
  const readdir = fs.readdir;
  t.mock.method(fs, "readdir", async (path, ...args) => {
    if (path === dirname(f.source)) throw Object.assign(new Error("busy"), { code: "EACCES" });
    return readdir(path, ...args);
  });
  syncBuiltinESMExports();
  const r = await restoreFromQuarantine(f.opts);
  assert.deepEqual([r.restored, r.failed, r.reasons], [1, 1, { EACCES: 1 }]);
  assert.equal(await fs.readFile(f.source, "utf8"), "synthetic archived log");
});

test("restore without --force works on volumes without hard links", async (t) => {
  const f = await fixture(t);
  t.mock.method(fs, "link", async () => {
    throw Object.assign(new Error("synthetic volume"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  const r = await restoreFromQuarantine(f.opts);
  assert.equal(r.restored, 1);
  assert.equal(await fs.readFile(join(f.providerRoot, "session.jsonl"), "utf8"), "synthetic archived log");
  await assert.rejects(fs.stat(f.source), { code: "ENOENT" });
});

test("restore retry after an interrupted unlink moves the log only once", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.providerRoot);
  const dest = join(f.providerRoot, "session.jsonl");
  await fs.link(f.source, dest);
  const first = await restoreFromQuarantine({ ...f.opts, force: true });
  const retry = await restoreFromQuarantine({ ...f.opts, force: true });
  assert.deepEqual([first.restored, retry.restored], [1, 0]);
  assert.equal(await fs.readFile(dest, "utf8"), "synthetic archived log");
});

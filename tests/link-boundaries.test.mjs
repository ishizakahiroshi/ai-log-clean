/**
 * Archive / delete must stop at the same link boundary that restore uses:
 * the provider root (and anything above it) may be a symlink / junction the
 * user set up on purpose, but a link *below* the provider root must never
 * redirect a move or removal to a tree outside the provider.
 *
 * All fixtures are synthetic and live under os.tmpdir().
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute, basename } from "node:path";

import { moveToQuarantine, removeWithinRoot } from "../src/utils/fs.mjs";

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function removeFixtureRoot(root) {
  const target = resolve(root);
  const rel = relative(resolve(tmpdir()), target);
  assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel));
  assert.ok(basename(target).startsWith("alc-link-boundary-"));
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

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "alc-link-boundary-"));
  t.after(() => removeFixtureRoot(root));
  const providerRoot = join(root, "fake-home", "provider");
  const quarantineRoot = join(root, "fake-home", ".ai-log-clean", "quarantine");
  const outside = join(root, "outside-provider");
  const victim = join(outside, "old-project");
  await fs.mkdir(providerRoot, { recursive: true });
  await fs.mkdir(victim, { recursive: true });
  await fs.writeFile(join(victim, "notes.txt"), "synthetic unrelated data");
  return { root, providerRoot, quarantineRoot, outside, victim };
}

test("archive refuses a source reached through a link below the provider root", async (t) => {
  const f = await fixture(t);
  await fs.symlink(f.outside, join(f.providerRoot, "redirect"), LINK_TYPE);
  const source = join(f.providerRoot, "redirect", "old-project");
  await assert.rejects(
    moveToQuarantine({
      source,
      sourceRoot: f.providerRoot,
      provider: "codex",
      quarantineRoot: f.quarantineRoot,
      today: "2026-07-10",
    }),
    (err) => err?.reason === "linked-path",
  );
  assert.equal(await fs.readFile(join(f.victim, "notes.txt"), "utf8"), "synthetic unrelated data");
});

test("delete refuses a source reached through a link below the provider root", async (t) => {
  const f = await fixture(t);
  await fs.symlink(f.outside, join(f.providerRoot, "redirect"), LINK_TYPE);
  const source = join(f.providerRoot, "redirect", "old-project");
  await assert.rejects(
    removeWithinRoot({ source, sourceRoot: f.providerRoot }),
    (err) => err?.reason === "linked-path",
  );
  assert.equal(await fs.readFile(join(f.victim, "notes.txt"), "utf8"), "synthetic unrelated data");
});

test("delete refuses a source that is lexically outside the provider root", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    removeWithinRoot({ source: f.victim, sourceRoot: f.providerRoot }),
    (err) => err?.reason === "escape",
  );
  assert.equal(await fs.readFile(join(f.victim, "notes.txt"), "utf8"), "synthetic unrelated data");
});

test("archive still works when the provider root itself is a link", async (t) => {
  const f = await fixture(t);
  const linkedRoot = join(f.root, "fake-home", "linked-provider");
  await fs.symlink(f.outside, linkedRoot, LINK_TYPE);
  const target = await moveToQuarantine({
    source: join(linkedRoot, "old-project"),
    sourceRoot: linkedRoot,
    provider: "codex",
    quarantineRoot: f.quarantineRoot,
    today: "2026-07-10",
  });
  assert.equal(await fs.readFile(join(target, "notes.txt"), "utf8"), "synthetic unrelated data");
  await assert.rejects(fs.stat(f.victim), { code: "ENOENT" });
});

test("delete removes a plain entry inside the provider root", async (t) => {
  const f = await fixture(t);
  const entry = join(f.providerRoot, "2026", "rollout-a.jsonl");
  await fs.mkdir(join(f.providerRoot, "2026"));
  await fs.writeFile(entry, "synthetic log");
  await removeWithinRoot({ source: entry, sourceRoot: f.providerRoot });
  await assert.rejects(fs.stat(entry), { code: "ENOENT" });
});

test("many_ai_cli: a linked <profile>/sessions subdir is not scanned", async (t) => {
  const f = await fixture(t);
  const home = join(f.root, "fake-home");
  const subs = join(home, ".many-ai-cli", "subscriptions");
  const profile = join(subs, "grok", "profile-x");
  await fs.mkdir(profile, { recursive: true });
  // sessions -> outside: listSessionDirs(…, 2) would yield outside/<a>/<b>
  await fs.mkdir(join(f.outside, "nested", "deep"), { recursive: true });
  await fs.writeFile(join(f.outside, "nested", "deep", "file.txt"), "synthetic");
  const old = new Date("2020-01-01T00:00:00Z");
  await fs.utimes(join(f.outside, "nested", "deep", "file.txt"), old, old);
  await fs.symlink(f.outside, join(profile, "sessions"), LINK_TYPE);

  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const provider = await import("../src/providers/many-ai-cli.mjs");
    const found = await provider.scan(new Date());
    assert.deepEqual(found, []);
  } finally {
    process.env.HOME = savedHome;
    process.env.USERPROFILE = savedUserProfile;
  }
});

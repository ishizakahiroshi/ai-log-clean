/**
 * quarantine restore treats each directory under quarantine/<date>/ as a
 * provider name. Names that only exist on Object.prototype (__proto__,
 * toString, constructor) must not resolve to a restore root, and a root that is
 * not an absolute path must be refused, so nothing is written relative to the
 * current directory and one bad directory does not stop the rest of the batch.
 * Run: node --test tests/restore-provider-name.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveProviderSourceRoot,
  restoreFromQuarantine,
} from "../src/commands/quarantine.mjs";

const DATE = "2026-07-10";

test("resolveProviderSourceRoot: inherited Object.prototype names are unknown providers", () => {
  const roots = { codex: join(tmpdir(), "alc-synthetic-codex") };
  for (const name of ["__proto__", "toString", "constructor", "hasOwnProperty"]) {
    assert.throws(() => resolveProviderSourceRoot(name, "a/b.jsonl", roots), /unknown provider/, name);
  }
});

test("resolveProviderSourceRoot: a root that is not an absolute path is refused", () => {
  assert.throws(
    () => resolveProviderSourceRoot("codex", "a.jsonl", { codex: "relative/root" }),
    /absolute/,
  );
  assert.throws(
    () => resolveProviderSourceRoot("copilot", "a.log", { copilot: () => "relative/root" }),
    /absolute/,
  );
  assert.throws(
    () => resolveProviderSourceRoot("copilot", "a.log", { copilot: () => undefined }),
    /absolute/,
  );
});

test("restore: prototype-named provider dirs fail without writing under cwd or stopping the batch", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "alc-proto-"));
  const savedCwd = process.cwd();
  t.after(async () => {
    process.chdir(savedCwd);
    await rm(base, { recursive: true, force: true });
  });

  const q = join(base, "quarantine");
  const sessions = join(base, "codex-sessions");
  const cwd = join(base, "cwd");
  await mkdir(cwd, { recursive: true });
  await mkdir(sessions, { recursive: true });

  for (const provider of ["__proto__", "toString", "constructor", "codex"]) {
    const dir = join(q, DATE, provider, "x");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "y.jsonl"), "synthetic\n");
  }

  process.chdir(cwd);
  const result = await restoreFromQuarantine({
    date: DATE,
    quarantineRoot: q,
    providerRoots: { codex: sessions },
  });

  assert.equal(result.restored, 1);
  assert.equal(result.failed, 3);
  assert.deepEqual(result.reasons, { "unknown-provider": 3 });
  assert.ok(existsSync(join(sessions, "x", "y.jsonl")));
  assert.deepEqual(await readdir(cwd), []);
});

test("restore: a known provider with a relative root is counted as relative-root, not unknown-provider", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "alc-relroot-"));
  const savedCwd = process.cwd();
  t.after(async () => {
    process.chdir(savedCwd);
    await rm(base, { recursive: true, force: true });
  });

  const q = join(base, "quarantine");
  const cwd = join(base, "cwd");
  await mkdir(cwd, { recursive: true });
  const dir = join(q, DATE, "opencode");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "synthetic.log"), "synthetic\n");

  process.chdir(cwd);
  const result = await restoreFromQuarantine({
    date: DATE,
    quarantineRoot: q,
    providerRoots: { opencode: () => join("relative", "log") },
  });

  assert.equal(result.restored, 0);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.reasons, { "relative-root": 1 });
  assert.deepEqual(await readdir(cwd), []);
});

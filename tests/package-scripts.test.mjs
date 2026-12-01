/**
 * Every scheduled run fetches this repository with `npx -y github:...`.
 * When a git dependency declares a prepare-style lifecycle script, npm
 * installs its devDependencies (without a lockfile here) and runs that script
 * on the user's machine at each fetch. Keep package.json free of those hooks;
 * developer-only setup lives in explicitly named scripts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
);

const FETCH_TIME_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
  "prepack",
  "postpack",
];

test("package.json runs no lifecycle script when fetched as a git dependency", () => {
  const scripts = pkg.scripts ?? {};
  const present = FETCH_TIME_SCRIPTS.filter((name) => Object.hasOwn(scripts, name));
  assert.deepEqual(present, []);
});

test("the git hook setup stays available as an explicit developer script", () => {
  assert.equal(pkg.scripts?.hooks, "husky");
});

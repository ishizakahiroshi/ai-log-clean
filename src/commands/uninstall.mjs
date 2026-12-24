/**
 * `uninstall` subcommand: stop the schedule and remove the OS registration.
 * `--purge` additionally removes ~/.ai-log-clean/ (config, quarantine, logs).
 */

import { parseArgs } from "node:util";
import { rm } from "node:fs/promises";
import { CONFIG_DIR } from "../config.mjs";
import { currentScheduler } from "../scheduler/index.mjs";

/**
 * Strict parse of `uninstall` options (`--purge=false` must not purge).
 *
 * @param {string[]} argv
 */
export function parseUninstallArgs(argv) {
  return parseArgs({
    args: argv,
    options: {
      purge: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
}

export async function run(argv) {
  let values;
  try {
    ({ values } = parseUninstallArgs(argv));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\nSee 'ai-log-clean --help' for usage.\n`,
    );
    return 2;
  }

  const scheduler = currentScheduler();
  let schedulerError = null;
  try {
    await scheduler.uninstall();
  } catch (err) {
    // Don't let a scheduler failure block --purge: the user should still be
    // able to wipe config + quarantine. (A job that was never registered is
    // not a failure.) The exit code reports it below.
    schedulerError = err instanceof Error ? err.message : String(err);
  }

  if (values.purge) {
    await rm(CONFIG_DIR, { recursive: true, force: true });
    if (schedulerError) {
      // The job may still run, now with the default settings: not a success.
      process.stdout.write(`purged ${CONFIG_DIR}\n`);
      process.stderr.write(
        `scheduler uninstall failed: ${schedulerError}\nThe daily job may still be registered.\n`,
      );
      return 1;
    }
    if (typeof scheduler.purgeFiles === "function") await scheduler.purgeFiles();
    process.stdout.write(`uninstalled and purged ${CONFIG_DIR}\n`);
    return 0;
  }

  if (schedulerError) {
    process.stderr.write(`scheduler uninstall failed: ${schedulerError}\n`);
    return 1;
  }
  process.stdout.write(`uninstalled (config preserved at ${CONFIG_DIR})\n`);
  return 0;
}

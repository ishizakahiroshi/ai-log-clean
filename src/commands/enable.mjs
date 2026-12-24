/** `enable` subcommand: resume a paused schedule. */
import { currentScheduler } from "../scheduler/index.mjs";
import { parseOptionsOrReport } from "../utils/errors.mjs";

export async function run(argv) {
  if (parseOptionsOrReport(argv) === null) return 2;
  await currentScheduler().enable();
  process.stdout.write(`enabled\n`);
  return 0;
}

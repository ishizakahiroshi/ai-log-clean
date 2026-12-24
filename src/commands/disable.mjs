/** `disable` subcommand: pause the schedule without removing config. */
import { currentScheduler } from "../scheduler/index.mjs";
import { parseOptionsOrReport } from "../utils/errors.mjs";

export async function run(argv) {
  if (parseOptionsOrReport(argv) === null) return 2;
  await currentScheduler().disable();
  process.stdout.write(`disabled\n`);
  return 0;
}

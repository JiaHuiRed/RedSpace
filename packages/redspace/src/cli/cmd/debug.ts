import { EOL } from "os"
import { Effect } from "effect"
import { cmd } from "./cmd"
import { maintenance } from "@/session/partner-guard"

const StartupCommand = cmd({
  command: "startup",
  describe: "print startup timing",
  builder: (yargs) => yargs,
  handler() {
    process.stdout.write(performance.now().toString() + EOL)
  },
})

const PartnerCommand = cmd({
  command: "partner [directory]",
  describe: "Inspect or recover a local workspace handoff without starting a session",
  builder: (yargs) => yargs
    .positional("directory", { type: "string", describe: "Workspace root (default: current directory)" })
    .option("soul", { type: "string", describe: "Code Soul ID; omit for project handoff" })
    .option("query", { type: "string", describe: "Search archived text" })
    .option("date", { type: "string", describe: "Local archive date YYYY-MM-DD" })
    .option("backup", { type: "boolean", describe: "Preserve the current draft before manual repair" })
    .option("restore", { type: "string", describe: "Restore this exact archived version" })
    .option("expect", { type: "string", describe: "Expected current fingerprint" })
    .option("pin-lines", { type: "number", describe: "Protect the first N lines of an existing Soul" })
    .conflicts("restore", ["pin-lines", "backup"])
    .conflicts("pin-lines", "backup")
    .strict(),
  async handler(args) {
    if (args.directory) process.chdir(args.directory)
    process.stdout.write((await Effect.runPromise(maintenance(args))) + EOL)
  },
})

// script/bench-startup.ts measures time through normal middleware and DB initialization.
export const DebugCommand = cmd({
  command: "debug",
  describe: false,
  builder: (yargs) => yargs.command(StartupCommand).command(PartnerCommand).demandCommand(),
  handler() {},
})

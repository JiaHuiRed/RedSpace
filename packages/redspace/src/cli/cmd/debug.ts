import { EOL } from "os"
import { cmd } from "./cmd"

const StartupCommand = cmd({
  command: "startup",
  describe: "print startup timing",
  builder: (yargs) => yargs,
  handler() {
    process.stdout.write(performance.now().toString() + EOL)
  },
})

// script/bench-startup.ts measures time through normal middleware and DB initialization.
export const DebugCommand = cmd({
  command: "debug",
  describe: false,
  builder: (yargs) => yargs.command(StartupCommand).demandCommand(),
  handler() {},
})

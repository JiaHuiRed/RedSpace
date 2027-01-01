import { statSync } from "node:fs"
import { resolve } from "node:path"
import { sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import * as Capacity from "@/storage/capacity"
import * as History from "@/storage/history"
import { backup, baseline, verify } from "@/storage/history-backup"
import { cmd } from "./cmd"

function report(data: object) {
  process.stdout.write(JSON.stringify(data) + "\n")
}

function compactAttachments() {
  let step = Capacity.attachments({ action: "scan", mode: "compact" })
  while (step.phase === "scanning") step = Capacity.attachments({ action: "continue", token: step.token })
  if (step.phase !== "ready") throw new Error("Attachment inventory did not complete")
  step = Capacity.attachments({ action: "apply", token: step.token })
  while (step.phase === "applying") step = Capacity.attachments({ action: "continue", token: step.token })
  if (step.phase !== "done") throw new Error("Attachment migration did not complete")
  return { changedParts: step.changedParts, skippedParts: step.skippedParts }
}

export const StorageCommand = cmd({
  command: "storage <action>",
  describe: "Back up, verify or partition the local database with the desktop closed",
  builder: (yargs) => yargs
    .positional("action", {
      choices: ["backup", "restore", "verify", "enable", "run", "disable"] as const,
      demandOption: true,
    })
    .option("backup", { type: "string", describe: "New portable backup path for backup/enable, source for restore/verify" })
    .option("destination", { type: "string", describe: "Restore to a new database file, never overwrite" })
    .option("compact", { type: "boolean", describe: "Rebuild the main file after enabling and verifying (needs extra disk space)" })
    .strict(),
  handler(args) {
    const file = Database.getPath()
    const target = args.backup && resolve(args.backup)
    if (args.compact && args.action !== "enable") throw new Error("--compact requires enable and a new --backup")
    if (args.destination && args.action !== "restore") throw new Error("--destination requires restore")
    if (args.action === "verify") return report(verify(target || file))
    if (args.action === "restore") {
      if (!target || !args.destination) throw new Error("Specify --backup and a new --destination")
      return report(backup(target, resolve(args.destination)))
    }
    const source = statSync(file)
    if (!source.isFile() || !source.size) throw new Error("No local database to maintain")
    if (args.action === "backup" || args.action === "enable") {
      if (!target) throw new Error("Specify a new --backup file")
      report({ backup: target, verified: backup(file, target) })
      if (args.action === "backup") return
    } else if (target) throw new Error("Unexpected --backup option")

    const before = baseline(file)
    const db = Database.Client()
    try {
      if (args.action === "disable") {
        db.run(sql`UPDATE history_config SET enabled=0 WHERE id=1`)
        return report({ enabled: false })
      }
      if (args.action === "run" && !History.enabled(db)) throw new Error("Enable history volumes with a verified backup first")
      report(compactAttachments())
      if (args.action === "enable")
        db.run(sql`INSERT INTO history_config(id,enabled) VALUES (1,1) ON CONFLICT(id) DO UPDATE SET enabled=1`)
      const job = History.sweep()
      let step = job.next()
      while (!step.done) step = job.next()
      report({ moved: step.value, verified: verify(file, before) })
      if (args.compact) {
        db.run("VACUUM")
        db.run("PRAGMA wal_checkpoint(TRUNCATE)")
        report({ verified: verify(file, before) })
      }
      report(Capacity.stats())
    } finally {
      Database.close()
    }
  },
})

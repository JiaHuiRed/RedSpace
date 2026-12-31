import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

const root = path.join(import.meta.dirname, "../../migration")

export const migrations = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => ({
    name,
    timestamp: Number(name.split("_")[0]),
    sql: readFileSync(path.join(root, name, "migration.sql"), "utf8"),
  }))
  .sort((a, b) => a.timestamp - b.timestamp)

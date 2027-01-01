import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"

export function init(path: string, options?: { readonly?: boolean }) {
  const sqlite = new DatabaseSync(path, { readOnly: options?.readonly === true })
  const db = drizzle({ client: sqlite })
  return db
}

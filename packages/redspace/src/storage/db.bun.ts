import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"

export function init(path: string, options?: { readonly?: boolean }) {
  const sqlite = new Database(path, options?.readonly ? { readonly: true } : { create: true })
  const db = drizzle({ client: sqlite })
  return db
}

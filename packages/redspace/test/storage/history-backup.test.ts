import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { backup, baseline, verify } from "@/storage/history-backup"
import { Volumes } from "@/storage/volumes"
import { tmpdir } from "../fixture/fixture"

const image = Buffer.from([0, 1, 255, 128, 0])
const digest = createHash("sha256").update(image).digest("hex")

test("a live WAL snapshot hydrates every kind and restores without the original volumes", async () => {
  await using tmp = await tmpdir()
  const source = path.join(tmp.path, "live.db")
  const portable = path.join(tmp.path, "portable.db")
  const restored = path.join(tmp.path, "restored.db")
  using live = new Database(source, { create: true })
  live.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE history_config(id integer primary key, enabled integer not null default 0);
    INSERT INTO history_config VALUES(1,1);
    CREATE TABLE part(data text,storage text);
    CREATE TABLE message(data text,storage text);
    CREATE TABLE group_history_line(seq integer primary key,text text,storage text);
    CREATE TABLE attachment_blob(digest text primary key,data blob not null,storage text);
    CREATE TABLE message_usage(id integer);
    INSERT INTO message_usage VALUES(1);
    CREATE TRIGGER message_usage_changed AFTER UPDATE OF data ON message BEGIN DELETE FROM message_usage; END;
  `)
  const volumes = new Volumes(source)
  const part = JSON.stringify({ type: "text", text: "这是一条消息" })
  const diffs = JSON.stringify([{ file: "test.ts", additions: 2 }])
  const line = "群聊 🌊"
  try {
    const ref = volumes.write("history", Buffer.from(part))
    live.run("INSERT INTO part VALUES(?,?)", ['{"type":"text"}', ref])
    live.run("INSERT INTO message VALUES(?,?)", [
      '{"role":"user","summary":{"title":"keep","diffs":[]}}',
      volumes.write("history", Buffer.from(diffs)),
    ])
    live.run("INSERT INTO group_history_line VALUES(1,'',?)", [volumes.write("history", Buffer.from(line))])
    live.run("INSERT INTO attachment_blob VALUES(?,X'',?)", [digest, volumes.write("media", image)])
    volumes.flush()
  } finally {
    volumes.close()
  }
  const original = fs.readFileSync(source)
  const wal = fs.readFileSync(source + "-wal")
  const counts = {
    history: 3,
    media: 1,
    bytes: Buffer.byteLength(part + diffs + line) + image.length,
    attachments: 1,
    attachmentBytes: image.length,
  }
  expect(verify(source)).toEqual(counts)
  expect(backup(source, portable)).toEqual(counts)
  expect(fs.readFileSync(source)).toEqual(original)
  expect(fs.readFileSync(source + "-wal")).toEqual(wal)
  expect(live.query("SELECT enabled FROM history_config").get()).toEqual({ enabled: 1 })
  expect(live.query("SELECT storage IS NOT NULL AS archived FROM part").get()).toEqual({ archived: 1 })
  expect(fs.existsSync(portable + "-wal")).toBe(false)
  const inline = { ...counts, history: 0, media: 0, bytes: 0 }
  expect(verify(portable)).toEqual(inline)
  expect(backup(portable, restored)).toEqual(inline)
  using copy = new Database(restored)
  expect(copy.query("SELECT * FROM history_config").get()).toEqual({ id: 1, enabled: 0 })
  expect(copy.query("SELECT * FROM part").get()).toEqual({ data: part, storage: null })
  expect(copy.query("SELECT * FROM group_history_line").get()).toEqual({ seq: 1, text: line, storage: null })
  expect(copy.query("SELECT * FROM message").get()).toEqual({
    data: `{"role":"user","summary":{"title":"keep","diffs":${diffs}}}`,
    storage: null,
  })
  expect(copy.query("SELECT * FROM attachment_blob").get()).toEqual({
    digest,
    data: new Uint8Array(image),
    storage: null,
  })
  expect(copy.query("SELECT * FROM message_usage").get()).toEqual({ id: 1 })
  copy.run("UPDATE message SET data='{}'")
  expect(copy.query("SELECT * FROM message_usage").get()).toBeNull()
})

test("old schemas are copied without migrations or changes to existing destinations", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "old.db")
  using db = new Database(file, { create: true })
  db.exec("CREATE TABLE part(data text); INSERT INTO part VALUES('old');")
  const copy = path.join(tmp.path, "copy.db")
  backup(file, copy)
  using old = new Database(copy, { readonly: true })
  expect(old.query("SELECT * FROM part").all()).toEqual([{ data: "old" }])
  expect(old.query("SELECT name FROM sqlite_schema").all()).toEqual([{ name: "part" }])
  const empty = path.join(tmp.path, "empty.db")
  fs.writeFileSync(empty, "")
  for (const target of [tmp.path, copy, file, empty]) expect(() => backup(file, target)).toThrow(/exists/)
  expect(fs.statSync(empty).size).toBe(0)
  const missing = path.join(tmp.path, "missing.db")
  expect(() => backup(missing, path.join(tmp.path, "unused.db"))).toThrow()
  expect(fs.existsSync(missing)).toBe(false)
})

test("legacy todos without a parent survive backup, but another orphan cannot take their place", async () => {
  await using tmp = await tmpdir()
  const source = path.join(tmp.path, "legacy.db")
  const copy = path.join(tmp.path, "copy.db")
  using db = new Database(source, { create: true })
  db.exec(`
    PRAGMA foreign_keys=OFF;
    CREATE TABLE session(id text primary key);
    CREATE TABLE todo(session_id text references session(id),position integer,content text);
    INSERT INTO todo VALUES('old', 1, 'keep'), ('current', 2, 'valid');
    INSERT INTO session VALUES('current');
  `)
  const before = baseline(source)
  expect(backup(source, copy)).toMatchObject({ orphanTodos: 1 })
  expect(verify(copy, before)).toMatchObject({ orphanTodos: 1 })
  db.run("UPDATE todo SET content = 'different' WHERE session_id = 'old'")
  expect(() => verify(source, before)).toThrow(/foreign key/)
  db.run("DELETE FROM session")
  expect(() => verify(source, before)).toThrow(/foreign key/)
})

test("keyset pages cover negative and large rowids without losing a reference", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "many.db")
  using db = new Database(file, { create: true })
  db.run("CREATE TABLE group_history_line(seq integer primary key,text text,storage text)")
  const volumes = new Volumes(file)
  try {
    const ref = volumes.write("history", Buffer.from("hello"))
    volumes.flush()
    db.run(
      `WITH RECURSIVE ids(n) AS (VALUES(-1) UNION ALL SELECT n+1 FROM ids WHERE n<255)
      INSERT INTO group_history_line SELECT n,'',? FROM ids`,
      [ref],
    )
    db.run("INSERT INTO group_history_line VALUES(9223372036854775807,'',?)", [ref])
  } finally {
    volumes.close()
  }
  const copy = path.join(tmp.path, "new.db")
  expect(backup(file, copy).history).toBe(258)
  using out = new Database(copy, { readonly: true })
  expect(
    out.query("SELECT count(*) AS n FROM group_history_line WHERE text='hello' AND storage IS NULL").get(),
  ).toEqual({ n: 258 })
})

test("broken references, attachment digests and foreign keys fail closed without leftovers", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "bad.db")
  const copy = path.join(tmp.path, "new.db")
  using db = new Database(file, { create: true })
  db.exec(`
    PRAGMA foreign_keys=OFF;
    CREATE TABLE part(data text,storage text);
    CREATE TABLE attachment_blob(digest text primary key,data blob,storage text);
    CREATE TABLE link(digest text references attachment_blob(digest));
    INSERT INTO link VALUES('missing');
  `)
  function rejected(reason?: RegExp) {
    const before = fs.readdirSync(tmp.path)
    expect(() => verify(file)).toThrow(reason)
    expect(() => backup(file, copy)).toThrow(reason)
    expect(fs.readdirSync(tmp.path)).toEqual(before)
  }
  rejected(/foreign key/)
  db.run("DELETE FROM link")
  db.run("INSERT INTO attachment_blob VALUES(?,X'01',NULL)", [digest])
  rejected(/digest/)
  const volumes = new Volumes(file)
  try {
    const ref = volumes.write("media", Buffer.from("not the original"))
    volumes.flush()
    db.run("UPDATE attachment_blob SET storage=?", [ref])
  } finally {
    volumes.close()
  }
  rejected(/digest/)
  db.run("DELETE FROM attachment_blob")
  db.run("INSERT INTO part VALUES('{}','missing')")
  rejected()
})

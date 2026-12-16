#!/usr/bin/env bun
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, statSync, writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { workspaceScope } from "./memory-scope.mjs"

const GLOBAL = "home/.redcode/MEMORY.md"
const PROJECT = "project/.redcode/MEMORY.md"
const DB = "supermemory.db"
const MANIFEST = "baseline.json"
const hash = (value) => createHash("sha256").update(value).digest("hex")
const json = (file) => JSON.parse(readFileSync(file, "utf8"))
const fileHash = (file) => hash(readFileSync(file))
const put = (file, value) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, value, { flag: "wx", mode: 0o600 })
}
const putJson = (file, value) => put(file, JSON.stringify(value, null, 2) + "\n")
const rowHash = (row) => hash(JSON.stringify([row.id, row.project, row.content]))

function check(ok, error) {
  if (!ok) throw new Error(error)
}

function contained(root, file) {
  const rel = relative(root, file)
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)
}

function copyDb(from, to) {
  const db = new Database(from, { readonly: true })
  try {
    db.query("VACUUM INTO ?").run(to)
  } finally {
    db.close()
  }
}

function snapshot(dir, db, global, project, notes) {
  check(db && global && project && notes.length <= 20, "snapshot 需要数据库、全局索引、项目根，最多 20 个正文")
  const source = workspaceScope(project)
  check(source, "无法识别源工作区")
  const root = realpathSync(project)
  const files = [[GLOBAL, realpathSync(global)]]
  const index = join(root, ".redcode", "MEMORY.md")
  if (existsSync(index)) {
    const canonical = realpathSync(index)
    check(contained(root, canonical), "项目索引不在项目内")
    files.push([PROJECT, canonical])
  }
  for (const note of notes) {
    const name = note.replaceAll("\\", "/")
    check(/^(docs\/notes\/|\.redcode\/docs\/)/.test(name) && name.endsWith(".md") &&
      name.split("/").every((part) => part && part !== "." && part !== ".." && !part.includes(":")), "正文路径越界")
    const file = realpathSync(join(root, name))
    check(contained(root, file), "正文不在项目内")
    files.push(["project/" + name, file])
  }
  check(new Set(files.map(([name]) => name)).size === files.length, "重复文件")
  for (const [, file] of files) check(statSync(file).isFile(), "源文件不是普通文件")
  mkdirSync(dir, { mode: 0o700 })
  const base = join(dir, "baseline")
  mkdirSync(base, { mode: 0o700 })
  copyDb(realpathSync(db), join(base, DB))
  for (const [name, file] of files) put(join(base, name), readFileSync(file))
  const manifest = {
    version: 1, source: source.key, label: source.label,
    db: fileHash(join(base, DB)),
    files: Object.fromEntries(files.map(([name]) => [name, fileHash(join(base, name))])),
  }
  putJson(join(dir, MANIFEST), manifest)
  return manifest
}

function baseline(dir) {
  const file = join(dir, MANIFEST)
  const manifest = json(file)
  check(manifest.version === 1 && /^ws:[a-f0-9]{64}$/.test(manifest.source), "无法识别试点清单")
  const base = join(dir, "baseline")
  check(fileHash(join(base, DB)) === manifest.db, "基线库已变化")
  for (const [name, digest] of Object.entries(manifest.files)) {
    const item = realpathSync(join(base, name))
    check(contained(base, item) && fileHash(item) === digest, "基线文件已变化")
  }
  return { base, manifest, digest: fileHash(file) }
}

function plan(dir, path) {
  const state = baseline(dir)
  const draftBytes = readFileSync(path)
  const draft = JSON.parse(draftBytes.toString("utf8"))
  check(typeof draft.topic === "string" && draft.topic.trim(), "缺少试点主题")
  check(Array.isArray(draft.sessions) && draft.sessions.length <= 5, "最多选 5 个已结束会话")
  check(Array.isArray(draft.edits) && draft.edits.length <= 5, "最多 5 项修改")
  const db = new Database(join(state.base, DB), { readonly: true })
  const targets = new Set()
  const replacements = []
  try {
    for (const edit of draft.edits) {
      check(typeof edit.evidence === "string" && edit.evidence.trim(), "修改必须注明证据")
      const name = edit.file
      const target = name ? name : edit.id
      check(!targets.has(target), "目标重复")
      targets.add(target)
      if (name) {
        check(Object.hasOwn(state.manifest.files, name) && edit.before === state.manifest.files[name], "文件未入基线或指纹已变化")
        const before = readFileSync(join(state.base, name), "utf8")
        const after = edit.text
        check(typeof after === "string" && Buffer.byteLength(after) <= 64 * 1024, "文件正文过大")
        if (name === GLOBAL || name === PROJECT) {
          check(after.length <= Math.min(before.length, name === GLOBAL ? 8800 : 4800), "索引增长或超过整理阈值")
        }
        if (before !== after) replacements.push({ file: name, before, after, evidence: edit.evidence })
        continue
      }
      check(Number.isSafeInteger(edit.id) && edit.id > 0, "需要明确的记忆 ID")
      const before = db.query("SELECT id, project, content FROM memories WHERE id = ?").get(edit.id)
      check(before && edit.before === rowHash(before), "记忆未入基线或指纹已变化")
      const global = before.project.toLowerCase() === "global"
      const claim = edit.claim === before.project && !global && !before.project.startsWith("ws:")
      check(claim || (edit.claim === undefined && (global || before.project === state.manifest.source)), "记忆不属于所选工作区")
      const content = claim ? before.content : edit.text
      check(typeof content === "string" && content.trim() && Buffer.byteLength(content) <= 64 * 1024, "不允许删除或写入超长正文")
      if (global) {
        const numbered = (value) => /^#(\d+)(?=\s|$)/.exec(value)?.[1]
        check(numbered(before.content) === numbered(content), "全局编号不能变化")
      }
      const after = { ...before, project: claim ? state.manifest.source : before.project, content }
      if (rowHash(before) !== rowHash(after)) replacements.push({ id: edit.id, before, after, evidence: edit.evidence })
    }
  } finally {
    db.close()
  }
  const draftDigest = hash(draftBytes)
  const digest = hash(JSON.stringify([state.digest, draftDigest, replacements]))
  return { ...state, batch: { digest, topic: draft.topic, replacements } }
}

function variant(target, state, apply) {
  mkdirSync(target, { mode: 0o700 })
  const project = join(target, "project")
  mkdirSync(project, { mode: 0o700 })
  const scope = workspaceScope(project)
  const replacements = apply ? state.batch.replacements : []
  // Use a SQLite-consistent copy; even a failed candidate cannot alter the baseline.
  const targetDb = join(target, DB)
  copyFileSync(join(state.base, DB), targetDb)
  const db = new Database(targetDb)
  try {
    db.transaction(() => {
      const update = db.query("UPDATE memories SET project = ?, content = ?, updated_at = datetime('now','localtime') WHERE id = ?")
      for (const item of replacements) if (item.id) update.run(item.after.project, item.after.content, item.id)
      db.query("UPDATE memories SET project = ? WHERE project = ?").run(scope.key, state.manifest.source)
    }).immediate()
  } finally {
    db.close()
  }
  for (const name of Object.keys(state.manifest.files)) {
    const entry = replacements.find((item) => item.file === name)
    put(join(target, name), entry?.after ?? readFileSync(join(state.base, name)))
  }
  return {
    project, home: join(target, "home"), config: join(target, "home/.redcode"),
    db: targetDb, audit: join(target, "memory-recall-audit.jsonl"),
  }
}

function fingerprints(root, state) {
  const files = [DB, ...Object.keys(state.manifest.files)]
  const wal = join(root, DB + "-wal")
  if (existsSync(wal) && statSync(wal).size > 0) files.push(DB + "-wal")
  return Object.fromEntries(files.map((name) => [name, fileHash(join(root, name))]))
}

function print(obj) {
  console.log(JSON.stringify(obj, null, 2))
}

function main([command, directory, ...args]) {
  check(command && directory, "用法：memory-dreaming.mjs <snapshot|inspect|review|replay|apply|rollback> <试点目录> ...")
  const requested = resolve(directory)
  if (command === "snapshot") return print(snapshot(requested, args[0], args[1], args[2], args.slice(3)))
  check(lstatSync(requested).isDirectory(), "试点目录须是真实本机路径")
  const dir = realpathSync(requested)
  if (command === "inspect") {
    const state = baseline(dir)
    const db = new Database(join(state.base, DB), { readonly: true })
    try {
      check(args.length <= 20 && args.every((id) => /^\d+$/.test(id)), "最多检查 20 个已选记忆 ID")
      const find = db.query("SELECT id, project, content FROM memories WHERE id = ?")
      print({
        files: state.manifest.files,
        rows: args.map((id) => find.get(Number(id))).filter(Boolean).map((row) => ({
          id: row.id, project: row.project, sha256: rowHash(row),
        })),
      })
    } finally {
      db.close()
    }
    return
  }
  const [path, approved] = args
  const state = plan(dir, path)
  const receipt = join(dir, "review-" + state.batch.digest + ".json")
  if (command === "review") {
    if (!existsSync(receipt)) putJson(receipt, state.batch)
    return print({ review: receipt, digest: state.batch.digest, changes: state.batch.replacements.length })
  }
  check(existsSync(receipt) && JSON.stringify(json(receipt)) === JSON.stringify(state.batch), "必须先审核这份候选")
  if (command === "replay") {
    const run = mkdtempSync(join(dir, "replay-"))
    return print({ A: variant(join(run, "A"), state, false), B: variant(join(run, "B"), state, true) })
  }
  check(approved === state.batch.digest, "确认指纹与已审核稿不符")
  const trial = join(dir, "rehearsal")
  const journal = join(dir, "rehearsal.json")
  if (command === "apply") {
    if (!state.batch.replacements.length) return print({ changes: 0 })
    check(!existsSync(trial) && !existsSync(journal), "此试点已有演练")
    try {
      const paths = variant(trial, state, true)
      putJson(journal, { approved, files: fingerprints(trial, state) })
      return print(paths)
    } catch (error) {
      // Preserve an incomplete rehearsal separately; a fresh attempt starts from baseline.
      const failed = mkdtempSync(join(dir, "failed-"))
      if (existsSync(trial)) renameSync(trial, join(failed, "candidate"))
      if (existsSync(journal)) renameSync(journal, join(failed, "receipt.json"))
      throw error
    }
  }
  if (command === "rollback") {
    const record = json(journal)
    check(record.approved === approved && JSON.stringify(fingerprints(trial, state)) === JSON.stringify(record.files),
      "演练副本已变化，保留现场，不能覆盖")
    const kept = mkdtempSync(join(dir, "rolled-back-"))
    renameSync(trial, join(kept, "candidate"))
    renameSync(journal, join(kept, "receipt.json"))
    return print(variant(trial, state, false))
  }
  throw new Error("未知命令")
}

try {
  process.umask(0o077)
  main(process.argv.slice(2))
} catch (error) {
  console.error("Dreaming: " + error.message)
  process.exitCode = 1
}

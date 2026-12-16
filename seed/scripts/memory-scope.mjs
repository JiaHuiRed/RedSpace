import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

// Resolve only Git's own worktree registration. A malformed .git file must not
// be able to make a directory borrow an unrelated checkout's memory scope.
function primaryRoot(root) {
  try {
    const marker = join(root, ".git")
    if (!lstatSync(marker).isFile()) return root
    const target = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(marker, "utf8"))?.[1]
    if (!target) return root
    const gitdir = realpathSync(resolve(root, target))
    const common = realpathSync(resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim()))
    if (basename(common) !== ".git" || dirname(gitdir) !== join(common, "worktrees")) return root
    const registered = readFileSync(join(gitdir, "gitdir"), "utf8").trim()
    if (!registered || realpathSync(resolve(gitdir, registered)) !== realpathSync(marker)) return root
    return dirname(common)
  } catch {
    return root
  }
}

export function workspaceScope(root) {
  if (!root) return null
  try {
    const dir = realpathSync(root)
    if (dirname(dir) === dir || !statSync(dir).isDirectory()) return null
    const owner = primaryRoot(dir)
    return {
      key: "ws:" + createHash("sha256").update(owner).digest("hex"),
      label: basename(owner),
    }
  } catch {
    return null
  }
}

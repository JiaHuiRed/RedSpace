// These are narrower than "destructive": an earlier wildcard grant must not
// authorize them. Only inspect arguments of an actual command node.
export function gitRedline(sub: string, args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") {
      if (sub === "add") return args.slice(i + 1).includes(".")
      return sub === "checkout" && i + 1 < args.length
    }
    if (sub === "commit" && ["-m", "--message", "-F", "--file"].includes(arg)) {
      i++
      continue
    }
    if (arg === "--no-verify") return true
    if (sub === "add" && (arg === "." || arg === "--all" || arg === "-A")) return true
    if (sub === "reset" && (arg === "--hard" || arg === "--merge")) return true
    if (sub === "checkout" && (arg === "--force" || arg === "-f")) return true
    if (sub === "clean" && (arg === "--force" || /^-[a-z]*f/i.test(arg))) return true
    if (sub === "push" && (arg === "-f" || /^--force(?:$|-with-lease)/.test(arg))) return true
    if (sub === "branch" && arg === "-D") return true
    if (sub === "stash" && (arg === "drop" || arg === "clear")) return true
    if (sub === "commit" && /^-[asqiv]*n/.test(arg)) return true
  }
  return false
}

export function shellRedline(cmd: string, args: string[]) {
  switch (cmd) {
    case "rm":
      return args.some((s) => /^-[a-z]*r/i.test(s) || s === "--recursive") &&
        args.some((s) => /^-[a-z]*f/i.test(s) || s === "--force")
    case "remove-item":
      return args.some((s) => /^-recurse$/i.test(s)) && args.some((s) => /^-force$/i.test(s))
    case "taskkill":
      return args.some((s) => /^\/im$/i.test(s))
    case "killall":
      return true
    case "psql":
    case "sqlite3":
    case "mysql":
    case "mariadb":
    case "sqlcmd":
    case "duckdb":
      return args.join(" ").split(";").some((sql) =>
        /\b(?:DROP\s+(?:TABLE|DATABASE)|ALTER\s+TABLE|TRUNCATE)\s/i.test(sql) ||
        (/\bDELETE\s+FROM\b/i.test(sql) && !/\bWHERE\b/i.test(sql)))
    default:
      return false
  }
}

export function checkEncoding(statement: string) {
  if (!/[^\x00-\x7f]/.test(statement)) return
  throw new Error("Writing non-ASCII text without an explicit encoding can corrupt it. Use a file tool or specify UTF-8.")
}

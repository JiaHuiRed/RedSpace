// Bundle the same view for a browser and for a folder independent of this checkout.
const { readFileSync, writeFileSync, copyFileSync, mkdirSync } = require("node:fs")
const { createHash } = require("node:crypto")
const { join } = require("node:path")
const dir = join(__dirname, "dist", "Chidou")
const read = path => readFileSync(join(__dirname, path), "utf8")
const mime = { svg: "svg+xml", png: "png", webp: "webp" }
const hashes = []
let html = read("index.html")
  .replace("<!doctype html>", () => "<!doctype html>\n<!--\n" + read("../../LICENSE") + "\n-->")
  .replace(/<link rel="stylesheet" href="(yard\.css)">/, (_, css) => "<style>" + read(css) + "</style>")
  .replace(/<script src="([a-z]+\.js)"><\/script>/g, (_, path) => {
    const code = read(path).replace(/\r\n?/g, "\n")
    hashes.push("'sha256-" + createHash("sha256").update(code).digest("base64") + "'")
    return "<script>" + code + "</script>"
  })
  .replace(/src="(\.\.\/\.\.\/packages\/app\/public\/pet\/[\w.-]+\.(png|webp|svg))"/g, (_, path, type) => {
    const bytes = readFileSync(join(__dirname, path))
    return 'src="data:image/' + mime[type] + ';base64,' + bytes.toString("base64") + '"'
  })
if (hashes.length !== 4 || html.includes("../../packages/") || html.includes("<script src="))
  throw Error("Incomplete offline bundle")
html = html.replace("script-src 'self'", "script-src " + hashes.join(" "))
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, "index.html"), html)
for (const file of ["desktop.cjs", "preload.cjs", "profile.cjs", "Start.cmd", "README.md", "package.json"]) {
  if (file === "package.json") {
    const pkg = JSON.parse(read(file))
    pkg.scripts = { start: pkg.scripts.start }
    writeFileSync(join(dir, file), JSON.stringify(pkg, null, 2) + "\n")
  } else if (file === "Start.cmd") {
    writeFileSync(join(dir, file), read(file).replace(/\r?\n/g, "\r\n"))
  } else copyFileSync(join(__dirname, file), join(dir, file))
}
copyFileSync(join(__dirname, "../../LICENSE"), join(dir, "LICENSE"))
console.log("Chidou", require("./package.json").version, "exported to", dir)

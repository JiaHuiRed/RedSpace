import { defineConfig } from "electron-vite"
import appPlugin, { channel, sourceMapPlugin } from "@redcode-ai/app/vite"
import { createRequire } from "node:module"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const require = createRequire(import.meta.url)

const REDCODE_SERVER_DIST = "../redspace/dist/node"

const targetPlatform = process.env.REDSPACE_TARGET_PLATFORM ?? process.platform
const appVersion = require("./package.json").version
const sentry = sourceMapPlugin("./out/renderer")

export default defineConfig({
  main: {
    define: {
      "import.meta.env.REDCODE_CHANNEL": JSON.stringify(channel),
    },
    build: {
      rolldownOptions: {
        input: { index: "src/main/index.ts", sidecar: "src/main/sidecar.ts" },
      },
      // Bundle pure JS dependencies. The sidecar loads native packages from the desktop manifest.
      externalizeDeps: { exclude: ["effect", "drizzle-orm"] },
    },
    plugins: [
      {
        name: "redcode:server-bundle",
        enforce: "pre",
        resolveId: {
          filter: { id: /^virtual:redcode-server$/ },
          handler() {
            return { id: "./node.js", external: true }
          },
        },
        async writeBundle({ dir: outDir }) {
          if (!outDir) this.error("The sidecar and its runtime assets require a directory output.")
          const configDir = import.meta.dirname
          const dist = path.resolve(configDir, REDCODE_SERVER_DIST)
          const redspaceNodeModules = path.resolve(configDir, "../redspace/node_modules")

          await fs.mkdir(outDir, { recursive: true })

          await fs.copyFile(path.join(dist, "node.js"), path.join(outDir, "node.js"))
          for (const name of await fs.readdir(dist)) {
            // Keep the matching ast-grep binding next to its relative require in node.js.
            if (name.endsWith(".wasm") || (name.endsWith(".node") && name.includes(targetPlatform + "-" + process.arch))) {
              await fs.copyFile(path.join(dist, name), path.join(outDir, name))
            }
          }

          // jsonc-parser (no deps, needed by bundle as external)
          const jp = path.join(redspaceNodeModules, "jsonc-parser")
          await fs.cp(jp, path.join(outDir, "node_modules/jsonc-parser"), { recursive: true, dereference: true })

          if (targetPlatform === "win32" && process.arch === "x64") {
            // Bun's isolated linker keeps the DLL and N-API binding next to their respective owners.
            const copy = async (from: string, name: string) => {
              const pkg = createRequire(from).resolve(`${name}/package.json`)
              await fs.cp(path.dirname(pkg), path.join(outDir, "node_modules", name), {
                recursive: true,
                dereference: true,
              })
              return pkg
            }
            const sdk = await copy(path.resolve(configDir, "../redspace/package.json"), "@ff-labs/fff-node")
            await copy(sdk, "@ff-labs/fff-bin-win32-x64")
            const ffi = await copy(sdk, "ffi-rs")
            await copy(ffi, "@yuuang/ffi-rs-win32-x64-msvc")
          }
        },
      },
    ],
  },
  preload: {
    define: {
      "process.env.npm_package_version": JSON.stringify(appVersion),
    },
    build: {
      rolldownOptions: {
        input: { index: "src/preload/index.ts", pet: "src/preload/pet.ts" },
        output: {
          format: "cjs",
          entryFileNames: "[name].js",
        },
      },
    },
  },
  renderer: {
    define: {
      "import.meta.env.REDCODE_CHANNEL": JSON.stringify(channel),
      "import.meta.env.REDCODE_VERSION": JSON.stringify(appVersion),
    },
    plugins: [appPlugin, sentry],
    publicDir: "../../../app/public",
    root: "src/renderer",
    build: {
      sourcemap: channel !== "prod" ? true : sentry || process.env.REDSPACE_RENDERER_SOURCEMAPS === "1" ? "hidden" : false,
      rolldownOptions: {
        input: {
          v2: "src/renderer/v2.html",
          pet: "src/renderer/pet.html",
        },
      },
    },
  },
})

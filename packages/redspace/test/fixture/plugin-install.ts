import path from "node:path"
import { installPlugin, patchPluginConfig, readPluginManifest, type PatchInput } from "@/plugin/install"
import { Filesystem } from "@/util/filesystem"

// Resolve packages locally so both in-process and concurrent installs use the same on-disk fixtures.
export async function installFixture(
  directory: string,
  target: string | Error,
  spec: string,
  options: Partial<Omit<PatchInput, "directory" | "spec" | "targets">> = {},
  holdMs = 0,
) {
  const installed = await installPlugin(spec, {
    resolve: async () => {
      if (target instanceof Error) throw target
      return target
    },
  })
  if (!installed.ok) return installed
  const manifest = await readPluginManifest(installed.target)
  if (!manifest.ok) return manifest
  return patchPluginConfig(
    { spec, targets: manifest.targets, directory, worktree: directory, vcs: "git", ...options },
    {
      readText: (file) => Filesystem.readText(file),
      write: async (file, text) => {
        // Simulate a slow write while the configuration lock is held.
        if (holdMs > 0) await Bun.sleep(holdMs)
        await Filesystem.write(file, text)
      },
      exists: (file) => Filesystem.exists(file),
      files: (dir, name) => [path.join(dir, `${name}.jsonc`), path.join(dir, `${name}.json`)],
    },
  )
}

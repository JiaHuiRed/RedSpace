import { createRequire } from "node:module"

// ffi-rs opens the DLL by its physical filename, outside Electron's virtual ASAR filesystem.
const load = createRequire(import.meta.url.replace("/app.asar/", "/app.asar.unpacked/"))
export const { FileFinder }: typeof import("@ff-labs/fff-node") = load("@ff-labs/fff-node")

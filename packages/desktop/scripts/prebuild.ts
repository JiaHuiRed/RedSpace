#!/usr/bin/env bun
import { $ } from "bun"

import { resolveChannel } from "./utils"

const channel = resolveChannel()
await $`bun ./scripts/copy-icons.ts ${channel}`
await $`bun ./scripts/copy-metainfo.ts ${channel}`

if (channel === "prod" && (process.env.REDSPACE_TARGET_PLATFORM ?? process.platform) === "win32") {
  await $`bun ./scripts/prepare-windows-assets.ts`
}
await $`cd ../redspace && bun script/build-node.ts`

import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import { adoptBaby, keepsakes, settleBaby, teachBaby } from "@redcode-ai/ui/token-baby"
import { GuiV2Shell } from "../../src/gui-v2"
import { resolveBrowserConnection } from "../../src/utils/browser-server"
import { createSdkForServer } from "../../src/utils/server"

// The web entry has no Electron bridge. Use real growth rules in an isolated profile.
let record = adoptBaby(1)
for (let i = 0; i < 129; i++) {
  record = settleBaby(record, {
    activity: "searching", output: 4000, failed: false, recovered: false,
    report: { output: 6025, tools: 3, context: 81000, limit: 100000, hit: 82.35, tps: 73.3, total: 472800 },
  }, i + 2)
  if (record.post?.inbox && record.bond < 126) record = teachBaby(record, { command: "open", revision: record.revision }, i + 2)
}
for (const command of keepsakes) {
  if (record.post?.album.some((l) => l.subject === command))
    record = teachBaby(record, { command, revision: record.revision }, 130)
}
render(() => createComponent(GuiV2Shell, {
    serverKey: "desktop:local",
    connect: async () => createSdkForServer({ server: resolveBrowserConnection().target }),
    desktopPet: {
      activate() {},
      update: async () => false,
      onClosed: () => () => {},
      baby: {
        read: async () => record,
        change: async (action) => record = teachBaby(record, action, Date.now()),
        onChange: () => () => {},
      },
    },
}), document.getElementById("root"))

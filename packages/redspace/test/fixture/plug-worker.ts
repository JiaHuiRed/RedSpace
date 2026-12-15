import { installFixture } from "./plugin-install"

type Msg = {
  dir: string
  target: string
  mod: string
  holdMs?: number
}

const msg = JSON.parse(process.argv[2]) as Partial<Msg>
if (!msg.dir || !msg.target || !msg.mod) throw new Error("Invalid plug worker input")
const result = await installFixture(msg.dir, msg.target, msg.mod, {}, msg.holdMs)
if (!result.ok) throw new Error(`Plugin install failed: ${result.code}`)
